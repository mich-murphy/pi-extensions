import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { constants, readFileSync } from "node:fs";
import { open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { Server } from "node:net";
import { join } from "node:path";
import { setImmediate as socketTurn } from "node:timers/promises";
import { promisify } from "node:util";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  fromRegex,
  record as generatedRecord,
  sampledFrom,
} from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertyTimeout } from "../../../test-support/hegel-settings.js";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { decodeConfiguration, loadConfiguration } from "../adapter/config.js";
import { applyLocal, readManaged, setupPaths } from "../onboarding/backend.js";
import {
  GATEWAY_MANAGED_CAPABILITY,
  GATEWAY_REMOTE_SETUP_CAPABILITIES,
} from "../onboarding/catalog.js";
import type { GatewayCatalog } from "../onboarding/catalog.js";
import { digest } from "../onboarding/files.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { Restart } from "../onboarding/route.js";
import { decodeGateway, decodeManaged, parseJson } from "../onboarding/schema.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import { nativePropertySettings } from "./native-property-settings.js";
import { builtGateway, dialog, setupCommand } from "./onboarding-fixtures.js";

const operations = [
  "apply",
  "activate",
  "update",
  "link",
  "unlink",
  "concurrent save",
  "exit",
] as const;
const editModes = ["same", "different", "maximum", "uppercase"] as const;
const delivery = ["acknowledged", "ack lost after exit", "uncertain still live"] as const;
const interleavings = ["none", "before consent", "after commit"] as const;
const actionGenerator = generatedRecord({
  kind: sampledFrom(operations),
  edit: sampledFrom(editModes),
  delivery: sampledFrom(delivery),
  interleaving: sampledFrom(interleavings),
  others: booleans(),
  name: fromRegex("[a-z][a-z0-9-]{0,31}"),
});

type Operation = (typeof operations)[number];
type Action = ReturnType<typeof actionGenerator.doDraw>;
type Saved = { machineId: string; linked: boolean; label: string; updated: boolean };
type Control = {
  expected: string;
  live: string | undefined;
  locked: boolean;
  record: ManagedSetup;
  dispatched: ManagedSetup;
  adapterLabel: string;
  gatewayHash: string;
};
type HostAction = Exclude<Operation, "exit" | "concurrent save">;

type FrameObservation = { label: string; bytes: number };

const catalog: GatewayCatalog = {
  nix: null,
  native: { sourceRevision: "a".repeat(40), manifestSha256: "b".repeat(64), version: "0.4.8" },
};

function editName(action: Action, saved: Saved): string {
  const alternate = action.name === "a" ? "b" : "a";
  const choices = {
    same: saved.machineId,
    maximum: action.name.padEnd(32, "z"),
    uppercase: action.name.toUpperCase(),
    different: action.name === saved.machineId ? alternate : action.name,
  };

  return choices[action.edit];
}

function savedBy(kind: HostAction, saved: Saved, edited: string, label: string): Saved {
  const changes = {
    apply: { machineId: edited, label },
    activate: {},
    update: { updated: true },
    link: { linked: true },
    unlink: { linked: false },
  };

  return { ...saved, ...changes[kind] };
}

function isAvailable(kind: HostAction, saved: Saved): boolean {
  return (kind !== "update" || !saved.updated) && (kind !== "unlink" || saved.linked);
}

function answers(kind: HostAction, machine: string, label: string): Array<string | undefined> {
  return {
    apply: [`Label=${label}`, `Machine=${machine}`, "APPLY"],
    activate: ["Activate saved configuration", "APPLY"],
    update: ["Update gateway", "APPLY"],
    link: ["Link a remote computer", "APPLY"],
    unlink: ["Remove the remote link", "APPLY"],
  }[kind];
}

async function lockIsHeld(path: string): Promise<boolean> {
  const child = spawn(builtGateway, ["--setup-lock", path], { stdio: "ignore" });
  return new Promise((resolve, reject) => {
    child.once("exit", (status) => {
      resolve(status === 1);
    });
    child.once("error", reject);
  });
}

class FakeGateway {
  private server: Server | undefined;
  private joined = false;
  private loaded: { machineId: string; gatewaySha256: string } | undefined;
  readonly writes: Array<Control> = [];
  readonly rosterTraffic: Array<FrameObservation> = [];
  delivery: Action["delivery"] = "acknowledged";

  constructor(readonly paths: ReturnType<typeof setupPaths>) {}

  get live() {
    return this.loaded;
  }
  running = () => (this.joined ? this.loaded : undefined);

  loadSaved(): void {
    const bytes = readFileSync(this.paths.gateway);
    this.loaded = {
      machineId: decodeGateway(parseJson(bytes)).machineId,
      gatewaySha256: digest(bytes),
    };
  }

  async start(joined: boolean): Promise<void> {
    const bytes = await readFile(this.paths.gateway);
    const saved = decodeGateway(parseJson(bytes));
    const server = createServer((socket) => {
      socket.once("data", (data) => {
        const text = Buffer.from(data).subarray(4).toString("utf8");
        this.rosterTraffic.push({ label: text, bytes: Buffer.byteLength(data) });
        socket.end();
      });
    });
    server.listen(this.paths.socket);
    await once(server, "listening");
    this.server = server;
    this.loaded = { machineId: saved.machineId, gatewaySha256: digest(bytes) };
    this.joined = joined;
  }

  async stop(): Promise<void> {
    this.joined = false;
    this.loaded = undefined;
    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      server.close();
      await once(server, "close");
    }
  }

  connect = async (): Promise<void> => {
    if (this.loaded === undefined) {
      await this.start(true);
    } else if (this.loaded.gatewaySha256 === digest(await readFile(this.paths.gateway))) {
      this.joined = true;
    } else {
      throw new Error("The daemon still has a different generation");
    }
  };

  restart: Restart = async (setup) => {
    const bytes = await readFile(setup.gatewayPath);
    const expected = decodeGateway(parseJson(bytes)).machineId;
    const record = decodeManaged(parseJson(await readFile(this.paths.metadata)));
    const adapter = decodeConfiguration(parseJson(await readFile(this.paths.adapter)));
    const live = this.loaded?.machineId;
    this.writes.push({
      expected,
      live,
      locked: await lockIsHeld(this.paths.lock),
      record,
      dispatched: setup,
      adapterLabel: adapter.label,
      gatewayHash: digest(bytes),
    });
    if (this.delivery !== "uncertain still live" && live === expected) {
      await this.stop();
    }

    return this.delivery === "acknowledged" && live === expected ? "acknowledged" : "uncertain";
  };
}

function fakeProgram(
  version: string,
  pause: { armed: string; committed: string; waiting: string; resume: string },
): string {
  const metadata = JSON.stringify({
    name: "pi-gateway",
    version,
    wireVersions: [2],
    capabilities: [GATEWAY_MANAGED_CAPABILITY, ...GATEWAY_REMOTE_SETUP_CAPABILITIES],
  });

  return [
    "#!/bin/sh",
    `if [ "$1" = --version ]; then echo '${metadata}'; exit 0; fi`,
    `if [ "$1" = --setup-lock ] && [ -f ${JSON.stringify(pause.armed)} ]; then`,
    `  mv ${JSON.stringify(pause.armed)} ${JSON.stringify(pause.committed)} || exit $?`,
    `elif [ "$1" = --setup-lock ] && [ -f ${JSON.stringify(pause.committed)} ]; then`,
    `  rm ${JSON.stringify(pause.committed)} || exit $?`,
    `  exec 3<> ${JSON.stringify(pause.resume)}`,
    `  printf 'ready\\n' > ${JSON.stringify(pause.waiting)} || exit $?`,
    "  IFS= read -r ready <&3 || exit $?",
    "  exec 3>&-",
    "fi",
    `exec ${JSON.stringify(builtGateway)} "$@"`,
    "",
  ].join("\n");
}

async function fakeTools(root: string, name: string) {
  const old = join(root, "old");
  const next = join(root, "new");
  const tailscale = join(root, "tailscale");
  const pause = {
    armed: join(root, "armed"),
    committed: join(root, "committed"),
    waiting: join(root, "waiting"),
    resume: join(root, "resume"),
  };
  const status = JSON.stringify({
    BackendState: "Running",
    MagicDNSSuffix: "example.ts.net",
    Self: { ID: "nSelf", DNSName: `${name}.example.ts.net.`, TailscaleIPs: ["100.64.0.1"] },
  });
  await Promise.all([
    writeFile(old, fakeProgram("0.4.7", pause), { mode: 0o500 }),
    writeFile(next, fakeProgram("0.4.8", pause), { mode: 0o500 }),
    writeFile(tailscale, `#!/bin/sh\nprintf '%s\\n' '${status}'\n`, { mode: 0o500 }),
    promisify(execFile)("/usr/bin/mkfifo", ["-m", "600", pause.waiting, pause.resume]),
  ]);

  return { old, next, tailscale, pause };
}

async function concurrentSave(agent: string, name: string, label: string): Promise<void> {
  const config = await loadConfiguration(agent);
  const record = config === undefined ? undefined : await readManaged(agent, config);
  if (config === undefined || record === undefined) {
    throw new Error("Missing owned configuration in the setup fixture");
  }

  await saveOwnedPlan(
    agent,
    record,
    localPlan(
      { ...defaultChoices(name), machineId: name, label, scopeId: label.replace(" ", "-") },
      config.socketPath,
    ),
    true,
  );
}

function reviewedDialog(script: Array<string | undefined>, before: () => Promise<void>) {
  const ctx = dialog(script);
  const select = ctx.ui.select;
  let reviewed = false;
  ctx.ui.select = async (title, choices) => {
    const chosen = await select(title, choices);
    if (chosen?.endsWith(": Ready") === true && !reviewed) {
      reviewed = true;
      await before();
    }

    return chosen;
  };

  return ctx;
}

const transitions = [
  "restart acknowledged",
  "restart uncertain",
  "known rename",
  "unknown daemon",
  "already live",
  "prior concurrent save",
  "subsequent concurrent save",
] as const;
const reach = [...operations, ...transitions] as const;
type Reach = (typeof reach)[number];

type Observation = {
  kind: HostAction;
  delivery: Action["delivery"];
  interleaving: Action["interleaving"];
  connected: string | undefined;
  reviewed: Saved;
  live: string | undefined;
  known: string | undefined;
  stale: boolean;
  current: boolean;
  reviewedLive: boolean;
  sameName: boolean;
  eligible: boolean;
  messages: Array<string>;
  requests: Array<Control>;
};

type Trace = {
  observations: Array<Observation>;
  rosterTraffic: Array<FrameObservation>;
  controls: Array<Control>;
  reopened: string | undefined;
  saved: Saved;
};

class Walk {
  saved: Saved;
  readonly gateway: FakeGateway;
  readonly observations: Array<Observation> = [];
  private serial = 0;

  constructor(
    readonly agent: string,
    readonly tools: Awaited<ReturnType<typeof fakeTools>>,
    readonly initial: string,
  ) {
    this.saved = { machineId: initial, linked: false, label: initial, updated: false };
    this.gateway = new FakeGateway(setupPaths(agent));
  }

  async external(name: string): Promise<void> {
    const label = `concurrent ${this.serial}`;
    await concurrentSave(this.agent, name, label);
    this.saved = { ...this.saved, machineId: name, label, linked: false };
  }

  async step(action: Action): Promise<void> {
    this.serial++;
    if (action.kind === "exit") {
      await this.gateway.stop();
      if (action.others) {
        await this.gateway.start(false);
      }
    } else if (action.kind === "concurrent save") {
      await this.external(action.name);
    } else {
      await this.reviewed(action.kind, action);
    }
  }

  private async reviewed(kind: HostAction, action: Action): Promise<void> {
    if (!isAvailable(kind, this.saved)) {
      return;
    }

    const predicted = this.predict(kind, action);
    const before = await readFile(this.gateway.paths.gateway);
    const loaded = this.gateway.live;
    const live = loaded?.machineId;
    const known = this.gateway.running()?.machineId;
    const current = loaded?.gatewaySha256 === digest(before);
    const count = this.gateway.writes.length;
    this.gateway.delivery = action.delivery;
    const messages = await this.command({ ...predicted, interleaving: action.interleaving });
    await socketTurn();
    const committed = await readFile(this.gateway.paths.gateway);
    if (predicted.eligible && !predicted.stale) {
      this.saved = predicted.reviewed;
    }
    this.observations.push({
      ...predicted,
      delivery: action.delivery,
      interleaving: action.interleaving,
      connected: this.gateway.running()?.machineId,
      live,
      known,
      current,
      reviewedLive: loaded?.gatewaySha256 === digest(committed),
      messages,
      requests: this.gateway.writes.slice(count),
    });
  }

  private predict(kind: HostAction, action: Action) {
    const label = `reviewed ${this.serial}`;
    const editable = kind === "apply" && !this.saved.linked;
    const edited = editable ? editName(action, this.saved) : this.saved.machineId;
    const invalid = editable && action.edit === "uppercase";
    const eligible = !invalid && (kind !== "link" || this.saved.machineId === this.initial);
    const reviewed = savedBy(kind, this.saved, edited, label);
    const canInterleave = kind !== "link" && kind !== "unlink";
    const stale = eligible && canInterleave && action.interleaving !== "none";

    const sameName = edited === this.saved.machineId;
    return { kind, edited, label, invalid, eligible, reviewed, stale, sameName };
  }

  private async command({
    kind,
    edited,
    label,
    invalid,
    stale,
    interleaving,
  }: {
    kind: HostAction;
    edited: string;
    label: string;
    invalid: boolean;
    stale: boolean;
    interleaving: Action["interleaving"];
  }): Promise<Array<string>> {
    const script = invalid ? [`Machine=${edited}`] : answers(kind, edited, label);
    const afterCommit = stale && kind !== "activate" && interleaving === "after commit";
    const ctx = reviewedDialog(script, async () => {
      if (afterCommit) {
        await writeFile(this.tools.pause.armed, "", { mode: 0o600 });
      } else if (stale) {
        await this.external(this.saved.machineId);
      }
    });
    const messages: Array<string> = [];
    ctx.ui.notify = (message) => {
      messages.push(message);
    };
    const completing = setupCommand(
      this.agent,
      ctx,
      this.gateway.connect,
      {
        backend: { acquire: async () => this.tools.next },
        description: "Generated setup fixture",
        tailscale: this.tools.tailscale,
        restart: this.gateway.restart,
      },
      this.gateway.connect,
      { catalog, running: this.gateway.running },
    );

    if (afterCommit) {
      try {
        await this.intervene(kind, edited, label, completing);
      } catch (error) {
        await completing.catch(() => undefined);
        throw error;
      }
    }
    await completing;

    return messages;
  }

  private async intervene(
    kind: HostAction,
    edited: string,
    label: string,
    completing: Promise<void>,
  ): Promise<void> {
    const { waiting, resume } = this.tools.pause;
    await waitForInterleaving(waiting, completing);
    try {
      this.saved = savedBy(kind, this.saved, edited, label);
      await this.external(this.saved.machineId);
    } finally {
      await releaseInterleaving(resume);
    }
  }
}

async function waitForInterleaving(waiting: string, completing: Promise<void>): Promise<void> {
  const reader = promisify(execFile)("/bin/cat", [waiting]);
  try {
    const { stdout } = await Promise.race([
      reader,
      completing.then(() => {
        throw new Error("The action returned before its committed record could be interleaved");
      }),
    ]);
    if (stdout !== "ready\n") {
      throw new Error("Expected the review lock readiness signal");
    }
  } finally {
    reader.child.kill();
    await reader.catch(() => undefined);
  }
}

async function releaseInterleaving(resume: string): Promise<void> {
  const fifo = await open(resume, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    await fifo.writeFile("continue\n");
  } finally {
    await fifo.close();
  }
}

async function walkSteps(walk: Walk, steps: ReadonlyArray<Action>, index: number): Promise<void> {
  const action = steps[index];
  if (action !== undefined) {
    await walk.step(action);
    await walkSteps(walk, steps, index + 1);
  }
}

function drawSequence(tc: TestCase): Array<Action> {
  const edit = tc.draw(actionGenerator);
  const review = { ...edit, kind: "apply", interleaving: "none" } as const;
  const rename = { ...review, edit: "different" } as const;
  const unchanged = { ...review, edit: "same" } as const;
  const start = tc.draw(sampledFrom(["apply", "link", "activate", "update"] as const));
  const before: Array<Action> = [{ ...review, kind: start }];
  if (start === "link") {
    before.push({ ...review, kind: "unlink" });
  }
  const loseConnection = tc.draw(booleans());
  const exit = { ...review, kind: "exit", others: true } as const;
  const aroundRename = loseConnection ? [unchanged, exit, rename] : [unchanged, rename];
  const tail = tc.draw(arrays(actionGenerator, { maxSize: 12 }));

  return [...before, ...aroundRename, ...tail];
}

const traces = new Map<string, Trace>();

async function runScenario(
  tc: TestCase,
  inspect: (trace: Trace) => void,
  hit: (operation: Reach) => void,
): Promise<void> {
  const initial = tc.draw(fromRegex("[a-z][a-z0-9-]{0,31}"));
  const steps = drawSequence(tc);
  const input = JSON.stringify({ initial, steps });
  tc.note(input);
  const trace = traces.get(input) ?? (await walkScenario(initial, steps));
  traces.set(input, trace);
  for (const { kind } of steps) {
    if (kind === "concurrent save" || kind === "exit") {
      hit(kind);
    }
  }
  for (const observed of trace.observations) {
    hit(observed.kind);
    recordTransitions(observed, hit);
  }
  inspect(trace);
}

async function walkScenario(initial: string, steps: ReadonlyArray<Action>): Promise<Trace> {
  const root = await mkdtempSocket("ps-");
  vi.stubEnv("HOME", root);
  const agent = join(root, "agent");
  const tools = await fakeTools(root, initial);
  const walk = new Walk(agent, tools, initial);
  try {
    await applyLocal(
      agent,
      localPlan(
        { ...defaultChoices(initial), machineId: initial, label: initial },
        walk.gateway.paths.socket,
      ),
      { acquire: async () => tools.old },
      () => undefined,
    );
    await walk.gateway.start(true);
    await walkSteps(walk, steps, 0);
    await walk.gateway.stop();
    await walk.gateway.start(true);
    return {
      observations: walk.observations,
      rosterTraffic: walk.gateway.rosterTraffic,
      controls: walk.gateway.writes,
      reopened: walk.gateway.live?.machineId,
      saved: walk.saved,
    };
  } finally {
    await walk.gateway.stop();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

function needsRestart(action: Observation): boolean {
  return (
    action.eligible &&
    !action.stale &&
    action.live !== undefined &&
    action.known === action.reviewed.machineId &&
    (!action.reviewedLive ||
      !(action.kind === "activate" || (action.kind === "apply" && action.sameName)))
  );
}

function assertBinding(action: Observation): void {
  expect(action.requests.length > 0).toBe(needsRestart(action));
  for (const sent of action.requests) {
    expect(sent.expected).toBe(sent.live);
    expect(sent.expected).toBe(action.reviewed.machineId);
  }
}

function pendingName(action: Observation): boolean {
  const unknown = action.known === undefined && (action.kind !== "activate" || !action.current);

  return (
    action.eligible &&
    !action.stale &&
    action.live !== undefined &&
    (action.live !== action.reviewed.machineId || unknown)
  );
}

function recordTransitions(action: Observation, hit: (label: Reach) => void): void {
  if (needsRestart(action)) {
    hit(action.delivery === "acknowledged" ? "restart acknowledged" : "restart uncertain");
  }
  if (pendingName(action)) {
    hit(action.known === undefined ? "unknown daemon" : "known rename");
  }
  recordActivationAndSaves(action, hit);
}

function recordActivationAndSaves(action: Observation, hit: (label: Reach) => void): void {
  if (action.kind === "activate" && action.current && !action.stale) {
    hit("already live");
  }
  if (action.stale) {
    const before = action.interleaving === "before consent" || action.kind === "activate";
    hit(before ? "prior concurrent save" : "subsequent concurrent save");
  }
}

function assertOutcome(action: Observation): void {
  expect(action.messages).toHaveLength(1);
  const text = action.messages.join("\n");
  if (pendingName(action)) {
    expect(text).toContain(
      `Running machine ID: ${action.known ?? "unknown"}; saved machine ID: ${action.reviewed.machineId}`,
    );
    expect(text).toContain("Close all Pi sessions using this socket");
    expect(text).toContain("reopen Pi");
    expect(text).not.toContain("did not confirm the restart");
  }
}

function assertReview(action: Observation): void {
  if (action.stale) {
    expect(action.requests).toStrictEqual([]);
    expect(action.messages.join("\n").toLowerCase()).toContain("saved settings changed");
  }
  for (const sent of action.requests) {
    expect(sent.locked).toBe(true);
    expect(sent.dispatched).toStrictEqual(sent.record);
    expect(sent.gatewayHash).toBe(sent.record.gatewaySha256);
    expect(sent.adapterLabel).toBe(action.reviewed.label);
    expect(sent.record.executable.endsWith("/new")).toBe(action.reviewed.updated);
  }
}

function inspectActions(trace: Trace, assert: (action: Observation) => void): void {
  for (const action of trace.observations) {
    assert(action);
  }
}

const properties: ReadonlyArray<readonly [string, (trace: Trace) => void]> = [
  [
    "only an exact live machine match authorizes a restart",
    (trace) => {
      inspectActions(trace, assertBinding);
    },
  ],
  [
    "each reviewed action sends at most one restart even when its acknowledgement is lost",
    (trace) => {
      let requests = 0;
      for (const action of trace.observations) {
        requests += action.requests.length;
        expect(action.requests.length).toBeLessThanOrEqual(1);
      }
      expect(trace.controls).toHaveLength(requests);
    },
  ],
  [
    "every action reports an outcome and pending renames name both identities and the next step",
    (trace) => {
      inspectActions(trace, assertOutcome);
    },
  ],
  [
    "restart is dispatched under the setup lock for only the reviewed committed record",
    (trace) => {
      inspectActions(trace, assertReview);
    },
  ],
  [
    "Activate never restarts the saved generation already serving the socket",
    (trace) => {
      for (const action of trace.observations.filter(
        ({ kind, current, stale }) => kind === "activate" && current && !stale,
      )) {
        expect(action.requests).toStrictEqual([]);
        expect(action.connected).toBe(action.reviewed.machineId);
        expect(action.messages.join("\n")).toContain("Saved configuration activated");
      }
    },
  ],
  [
    "setup does not register a synthetic roster peer",
    (trace) => {
      expect(trace.rosterTraffic).toStrictEqual([]);
    },
  ],
  [
    "after closing sessions and reopening, the running identity equals the model's saved name",
    (trace) => {
      expect(trace.reopened).toBe(trace.saved.machineId);
    },
  ],
];

const walkSettings = nativePropertySettings(6);
const walkReach =
  (walkSettings.testCases ?? 0) >= 50 ? reach : (["apply", "known rename"] as const);

describe("managed setup state machine", () => {
  test.each(properties)("%s", { timeout: propertyTimeout(185_000, 50) }, async (_name, check) => {
    const observed = await reachRun(walkSettings, walkReach, async (tc, hit) => {
      await runScenario(tc, check, hit);
    });
    expect(observed.size).toBeGreaterThanOrEqual(walkReach.length);
  });
});

const editSets = [
  ["label"],
  ["scope"],
  ["grant"],
  ["label", "scope"],
  ["label", "grant"],
  ["scope", "grant"],
  ["label", "scope", "grant"],
] as const;
const applyReach = ["label current", "label old", "other current", "other old"] as const;

function applyAnswers(edits: ReadonlyArray<(typeof editSets)[number][number]>, value: string) {
  return [
    ...(edits.includes("label") ? [`Label=Edited ${value}`] : []),
    ...(edits.includes("scope") ? [`Scope=work-${value}`] : []),
    ...(edits.includes("grant") ? ["Permissions", "Allow", "Deny"] : []),
    "APPLY",
  ];
}

async function sameNameChange(tc: TestCase, hit: (label: string) => void): Promise<void> {
  const machine = tc.draw(fromRegex("[a-z][a-z0-9-]{0,31}"));
  const value = tc.draw(fromRegex("[a-z][a-z0-9]{0,15}"));
  const edits = tc.draw(sampledFrom(editSets));
  const state = tc.draw(sampledFrom(["loaded", "older"] as const));
  const labelOnly = edits.length === 1 && edits[0] === "label";
  const root = await mkdtempSocket("ps-");
  const agent = join(root, "agent");
  const gateway = new FakeGateway(setupPaths(agent));
  vi.stubEnv("HOME", root);
  try {
    const tools = await fakeTools(root, machine);
    const initial = localPlan(
      { ...defaultChoices(machine), machineId: machine },
      gateway.paths.socket,
    );
    const backend = { acquire: async () => tools.old };
    const live =
      state === "loaded"
        ? initial
        : localPlan({ ...initial.choices, scopeId: "old-runtime" }, gateway.paths.socket);
    const record = await applyLocal(agent, live, backend, () => undefined);
    await gateway.start(true);
    if (state === "older") {
      await saveOwnedPlan(agent, record, initial, true);
    }
    const ctx = dialog(applyAnswers(edits, value));
    const connected = async () => {
      await expect(lockIsHeld(gateway.paths.lock)).resolves.toBe(false);
      await gateway.connect();
    };
    await setupCommand(
      agent,
      ctx,
      connected,
      { backend, description: "Same-name setup fixture", restart: gateway.restart },
      connected,
      {
        running: () => {
          if (state === "loaded") {
            gateway.loadSaved();
          }
          return gateway.running();
        },
        catalog,
      },
    );
    const saved = decodeConfiguration(parseJson(await readFile(gateway.paths.adapter)));
    assertOnlyEdited(edits, initial, saved);
    expect(gateway.writes.map(({ expected }) => expected)).toStrictEqual(
      labelOnly && state === "loaded" ? [] : [machine],
    );
    hit(`${labelOnly ? "label" : "other"} ${state === "loaded" ? "current" : "old"}`);
    hit(edits.join("+"));
  } finally {
    await gateway.stop();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

function assertOnlyEdited(
  edits: ReadonlyArray<(typeof editSets)[number][number]>,
  initial: ReturnType<typeof localPlan>,
  adapter: ReturnType<typeof decodeConfiguration>,
): void {
  expect(adapter.machineId).toBe(initial.adapter.machineId);
  expect(adapter.label !== initial.adapter.label).toBe(edits.includes("label"));
  expect(adapter.scopeIds[0] !== initial.adapter.scopeIds[0]).toBe(edits.includes("scope"));
  expect(
    adapter.policies[0]?.permissions.length !== initial.adapter.policies[0]?.permissions.length,
  ).toBe(edits.includes("grant"));
}

const sameNameSettings = nativePropertySettings(10);
const sameNameRequired =
  (sameNameSettings.testCases ?? 0) >= 60
    ? [...applyReach, ...editSets.map((edits) => edits.join("+"))]
    : ["label current", "other current", "other old"];

describe("same-name settings changes", () => {
  test(
    "Apply skips a same-name restart iff the edit is label-only and its hash is live",
    { timeout: propertyTimeout(100_000, 60) },
    async () => {
      await reachRun(sameNameSettings, sameNameRequired, sameNameChange);
    },
  );
});

const sameNameEdits = ["label", "scope", "grant", "link"] as const;
const registration = ["registered", "unregistered"] as const;
const editCoverage = sameNameEdits.flatMap((edit) =>
  registration.map((status) => `${edit}/${status}`),
);

async function singleSameNameChange(tc: TestCase, hit: (label: string) => void): Promise<void> {
  const machine = tc.draw(fromRegex("[a-z][a-z0-9-]{0,31}"));
  const value = tc.draw(fromRegex("[a-z][a-z0-9]{0,15}"));
  const edit = tc.draw(sampledFrom(sameNameEdits));
  const status = tc.draw(sampledFrom(registration));
  const root = await mkdtempSocket("ps-");
  const agent = join(root, "agent");
  const gateway = new FakeGateway(setupPaths(agent));
  vi.stubEnv("HOME", root);
  try {
    const tools = await fakeTools(root, machine);
    const initial = localPlan(
      { ...defaultChoices(machine), machineId: machine },
      gateway.paths.socket,
    );
    const backend = { acquire: async () => tools.old };
    await applyLocal(agent, initial, backend, () => undefined);
    await gateway.start(status === "registered");
    const ctx = dialog(
      {
        label: [`Label=Edited ${value}`, "APPLY"],
        scope: [`Scope=work-${value}`, "APPLY"],
        grant: ["Permissions", "Allow", "Deny", "APPLY"],
        link: ["Link a remote computer", "APPLY"],
      }[edit],
    );
    const connected = vi.fn<() => Promise<void>>(async () => {
      await expect(lockIsHeld(gateway.paths.lock)).resolves.toBe(false);
      await gateway.connect();
    });
    await setupCommand(
      agent,
      ctx,
      connected,
      {
        backend,
        tailscale: tools.tailscale,
        description: "Same-name setup fixture",
        restart: gateway.restart,
      },
      connected,
      { running: gateway.running, catalog },
    );
    const next = decodeConfiguration(parseJson(await readFile(gateway.paths.adapter)));
    const nextGateway = decodeGateway(parseJson(await readFile(gateway.paths.gateway)));
    assertSingleEdit(edit, initial, next, nextGateway);
    expect(gateway.writes.map(({ expected }) => expected)).toStrictEqual(
      status === "registered" && edit !== "label" ? [machine] : [],
    );
    const notified = vi.mocked(ctx.ui.notify).mock.calls.flat().join(" ");
    const unknown = `Running machine ID: unknown; saved machine ID: ${machine}`;
    expect(connected).toHaveBeenCalledTimes(Number(status === "registered"));
    expect(notified.includes(unknown)).toBe(status === "unregistered");
    hit(edit);
    hit(status);
    hit(`${edit}/${status}`);
  } finally {
    await gateway.stop();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

function assertSingleEdit(
  edit: (typeof sameNameEdits)[number],
  initial: ReturnType<typeof localPlan>,
  adapter: ReturnType<typeof decodeConfiguration>,
  gateway: ReturnType<typeof decodeGateway>,
): void {
  expect(adapter.machineId).toBe(initial.adapter.machineId);
  expect(adapter.label !== initial.adapter.label).toBe(edit === "label");
  expect(adapter.scopeIds[0] !== initial.adapter.scopeIds[0]).toBe(edit === "scope");
  expect(
    adapter.policies[0]?.permissions.length !== initial.adapter.policies[0]?.permissions.length,
  ).toBe(edit === "grant");
  expect(gateway.remote !== undefined).toBe(edit === "link");
}

const singleNameSettings = nativePropertySettings(8);
const singleNameRequired =
  (singleNameSettings.testCases ?? 0) >= 60 ? editCoverage : [...sameNameEdits, ...registration];

describe("same-name witness for single edits", () => {
  test(
    "only a registered same-name witness authorizes one restart then a reconnect",
    { timeout: propertyTimeout(100_000, 60) },
    async () => {
      await reachRun(singleNameSettings, singleNameRequired, singleSameNameChange);
    },
  );
});

describe("dispatch with a competing save", () => {
  test("a competing save is refused while dispatch holds its reviewed generation", async () => {
    const root = await mkdtempSocket("ps-");
    const agent = join(root, "agent");
    const gateway = new FakeGateway(setupPaths(agent));
    vi.stubEnv("HOME", root);
    try {
      const machineId = "reviewed";
      const tools = await fakeTools(root, machineId);
      const backend = { acquire: async () => tools.old };
      const initial = localPlan({ ...defaultChoices(machineId), machineId }, gateway.paths.socket);
      await applyLocal(agent, initial, backend, () => undefined);
      await gateway.start(true);
      const send: Restart = async (setup, locked) => {
        await expect(concurrentSave(agent, "rival", "Concurrent")).rejects.toMatchObject({
          reason: "another Pi is changing the setup",
        });

        return gateway.restart(setup, locked);
      };
      const ctx = dialog(["Label=Reviewed commit", "Scope=reviewed-scope", "APPLY"]);
      await setupCommand(
        agent,
        ctx,
        gateway.connect,
        { backend, description: "Held restart dispatch", restart: send },
        gateway.connect,
        { running: gateway.running, catalog },
      );
      expect(
        gateway.writes.map(({ expected, adapterLabel }) => [expected, adapterLabel]),
      ).toStrictEqual([[machineId, "Reviewed commit"]]);
      await expect(concurrentSave(agent, "rival", "Concurrent")).resolves.toBeUndefined();
    } finally {
      await gateway.stop();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});
