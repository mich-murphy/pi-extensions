import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { loadConfiguration } from "../adapter/config.js";
import type { createAdapterRuntime } from "../adapter/runtime.js";
import { AdapterSession } from "../adapter/session.js";
import type { ToolArguments } from "../adapter/tools.js";
import { connectTransport, freshId } from "../adapter/transport.js";
import communication from "../index.js";
import type { PeersContext } from "../index.js";
import { applyLocal, readManaged, setupPaths } from "../onboarding/backend.js";
import type { SetupBackend } from "../onboarding/backend.js";
import { digest } from "../onboarding/files.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { Restart } from "../onboarding/route.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import type { Frame } from "../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../protocol/wire.js";
import { extensionFixture } from "./extension-fixture.js";
import { wireDelivery } from "./inbox-session-fixture.js";
import {
  dialog,
  nativeFixture,
  nativeIncarnation,
  nativeUntil,
  TAILNET,
  tailscaleFixture,
} from "./onboarding-fixtures.js";

type TestBackend = {
  backend: SetupBackend;
  description: string;
  tailscale?: string;
  restart?: Restart;
  runtime?: typeof createAdapterRuntime;
};

function extensionHost(testBackend?: TestBackend) {
  const notifications: Array<string> = [];
  const entries: Array<string> = [];
  const answers: Array<string | undefined> = [];
  let idle = true;
  let beforeConsent: (() => Promise<void>) | undefined;
  const ui = dialog(answers);

  const context: PeersContext = {
    mode: "rpc",
    hasUI: true,
    signal: undefined,
    isIdle: () => idle,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => "/work/repo",
      getSessionName: () => undefined,
      getHeader: () => null,
    },
    ui: {
      ...ui.ui,
      select: async (title, options) => {
        if (options.some((option) => /activate.*: Ready$/iu.test(option))) {
          const change = beforeConsent;
          beforeConsent = undefined;
          await change?.();
        }
        return ui.ui.select(title, options);
      },
      notify: (message: string) => {
        notifications.push(message);
      },
      setStatus: () => undefined,
    },
  };

  const sessionId = freshId();

  const fixture = extensionFixture({
    appendEntry: (type) => {
      entries.push(type);
    },
  });

  communication(fixture.api, testBackend);

  return {
    commands: fixture.commands,
    beforeActivation: (change: () => Promise<void>) => {
      beforeConsent = change;
    },
    notifications,
    unusedAnswers: () => answers.length,
    entries,
    setIdle: (value: boolean) => {
      idle = value;
    },
    event: async (type: "session_start" | "session_shutdown") =>
      fixture.event(type, { type }, context),
    command: async (args: string, next: Array<string | undefined> = []) => {
      answers.push(...next);
      const start = notifications.length;
      await fixture.command("peers", args, context);

      return notifications.slice(start);
    },
    tool: async (name: string, args: ToolArguments) => {
      const result = await fixture.tools.run(name, args);

      return result.details.value;
    },
  };
}

function requireSetup(setup: ManagedSetup | undefined): ManagedSetup {
  if (setup === undefined) {
    throw new Error("No managed record after fixture Apply");
  }
  return setup;
}

function upsertedLabels(events: ReadonlyArray<Extract<Frame, { op: "roster.event" }>["event"]>) {
  return events.flatMap((event) => (event.tag === "upsert" ? [event.peer.label] : []));
}

function identity(messages: Array<string>) {
  const status = messages.find((message) => message.includes("Exact runtime:"));

  const groups = status?.match(
    /machine=(?<machineId>[^ ]+) session=(?<sessionId>[^ ]+) nonce=(?<runtimeNonce>[^\n]+)/u,
  )?.groups;

  if (
    groups?.machineId === undefined ||
    groups.sessionId === undefined ||
    groups.runtimeNonce === undefined
  ) {
    throw new Error("Exact runtime identity unavailable");
  }

  return {
    machineId: groups.machineId,
    sessionId: groups.sessionId,
    runtimeNonce: groups.runtimeNonce,
  };
}

async function connected(host: ReturnType<typeof extensionHost>) {
  await nativeUntil(async () => {
    const messages = await host.command("status");

    return messages.some((message) => message.includes("Connected as"));
  });

  return identity(await host.command("status"));
}

async function localSetup(host: ReturnType<typeof extensionHost>) {
  await host.command("setup", ["Local only — no remote connections (recommended)", "APPLY"]);

  return { peer: await connected(host) };
}

async function relabel(host: ReturnType<typeof extensionHost>) {
  return host.command("setup", ["Label=Relabelled", "APPLY"]);
}

function reviewedEdit(edit: "label" | "scope", machineId: string) {
  return edit === "scope"
    ? { scope: "new-scope", label: machineId }
    : { scope: "local", label: "Reviewed label" };
}

describe("default extension factory native setup/upgrade/reset wiring", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  let host: ReturnType<typeof extensionHost>;
  beforeEach(async () => {
    fixture = await tailscaleFixture(defaultChoices(hostname()).machineId);
    agent = join(fixture.root, "agent");
    vi.stubEnv("HOME", fixture.root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    host = extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Explicit immutable native TEST fixture",
    });
  });
  afterEach(async () => {
    await host.event("session_shutdown");
    await nativeUntil(async () => !existsSync(setupPaths(agent).socket));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
  test("Pi's API-only default-factory invocation stays inert without configuration", async () => {
    const production = extensionHost();
    await production.event("session_start");
    const messages = await production.command("status");
    expect(production.commands.has("peers")).toBe(true);
    expect(production.commands.has("session-communication")).toBe(false);
    expect(messages.join("\n")).toContain("not enabled");
    expect(existsSync(agent)).toBe(false);
    await production.event("session_shutdown");
  });
  test("a reviewed edit replaces THIS idle runtime and loses only its reviewed volatile state", async () => {
    const before = await localSetup(host);
    expect(host.entries).toContain("peers-report");
    await host.command("setup", ["Keep and reconnect"]);
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
    await host.command("setup", ["Link a remote computer", "Back", "Back"]);
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
    const messages = await relabel(host);
    expect(messages.join("\n")).toContain("Settings changed");
    const after = await connected(host);
    expect(after.runtimeNonce).not.toBe(before.peer.runtimeNonce);
    expect(after.machineId).toBe(before.peer.machineId);
    expect(after.sessionId).toBe(before.peer.sessionId);
  });
  test("Apply leaves a live old gateway alone and Pi starts under the saved name after it exits", async () => {
    const { peer } = await localSetup(host);
    const paths = setupPaths(agent);
    const socket = await nativeIncarnation(paths.socket);
    const messages = await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
    expect(messages.join("\n")).toContain(
      `Running machine ID: ${peer.machineId}; saved machine ID: renamed-machine`,
    );
    expect(messages.join("\n")).toContain(
      "Close all Pi sessions using this socket, including this one",
    );
    await expect(nativeIncarnation(paths.socket)).resolves.toBe(socket);
    await expect(connected(host)).resolves.toStrictEqual(peer);
    expect(decodeGateway(parseJson(await readFile(paths.gateway))).machineId).toBe(
      "renamed-machine",
    );
    await host.event("session_shutdown");
    await nativeUntil(async () => !existsSync(paths.socket));
    await host.event("session_start");
    await expect(connected(host)).resolves.toMatchObject({ machineId: "renamed-machine" });
    await expect(nativeIncarnation(paths.socket)).resolves.not.toBe(socket);
  });

  test("Activate refuses the old generation after a rename and keeps this Pi's connection", async () => {
    const { peer } = await localSetup(host);
    const socket = await nativeIncarnation(setupPaths(agent).socket);
    await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
    const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(messages.join("\n")).toContain(
      `Running machine ID: ${peer.machineId}; saved machine ID: renamed-machine`,
    );
    expect(messages.join("\n")).toContain("No restart was sent");
    await expect(nativeIncarnation(setupPaths(agent).socket)).resolves.toBe(socket);
    await expect(connected(host)).resolves.toStrictEqual(peer);
  }, 30_000);

  async function tracedGateway() {
    const executable = join(fixture.root, "traced-gateway");
    const controls = join(fixture.root, "control-configs");
    await writeFile(controls, "", { mode: 0o600 });
    await writeFile(
      executable,
      [
        "#!/bin/sh",
        `if [ "$1" = --request-restart ]; then printf '%s\\n' "$2" >> ${JSON.stringify(controls)}; fi`,
        `exec ${JSON.stringify(fixture.executable)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o500 },
    );
    host = extensionHost({
      backend: { acquire: async () => executable },
      description: "Traced native fixture",
    });
    return controls;
  }

  test("no restart is dispatched on a second connection after rename verification", async () => {
    const controls = await tracedGateway();
    await localSetup(host);
    await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
    await expect(readFile(controls, "utf8")).resolves.toBe("");
  });

  test("no replaceable named control configuration is passed to the native helper", async () => {
    const controls = await tracedGateway();
    await localSetup(host);
    await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
    await expect(readFile(controls, "utf8")).resolves.not.toContain(".restart-");
  });

  test("Activate without a known running identity can join but cannot restart", async () => {
    const { peer } = await localSetup(host);
    const A = setupPaths(agent);
    const before = await nativeIncarnation(A.socket);
    const otherAgent = join(fixture.root, "other-agent");
    const other = extensionHost();
    await applyLocal(
      otherAgent,
      localPlan(defaultChoices(peer.machineId), A.socket),
      { acquire: async () => fixture.executable },
      () => undefined,
    );
    await expect(readFile(setupPaths(otherAgent).gateway)).resolves.toStrictEqual(
      await readFile(A.gateway),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", otherAgent);
    try {
      await other.command("setup", ["Activate saved configuration", "APPLY"]);
      await expect(nativeIncarnation(A.socket)).resolves.toBe(before);
    } finally {
      await other.event("session_shutdown");
      vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    }
    await expect(connected(host)).resolves.toStrictEqual(peer);
  });

  async function saveFromAnotherPi(machineId: string, label: string, scopeId = "local") {
    const config = await loadConfiguration(agent);
    if (config === undefined) {
      throw new Error("No fixture adapter config");
    }
    const setup = await readManaged(agent, config);
    if (setup === undefined) {
      throw new Error("No owned fixture config");
    }
    await saveOwnedPlan(
      agent,
      setup,
      localPlan({ ...defaultChoices(machineId), label, scopeId }, config.socketPath),
      true,
    );
  }

  test("Activate refuses an intervening save from another Pi after review", async () => {
    const { peer } = await localSetup(host);
    const before = await nativeIncarnation(setupPaths(agent).socket);
    const concurrentSave = vi.fn<() => Promise<void>>(async () =>
      saveFromAnotherPi(peer.machineId, "Concurrent edit"),
    );
    host.beforeActivation(concurrentSave);
    const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(concurrentSave).toHaveBeenCalledOnce();
    expect(messages.join("\n")).toContain("the saved settings changed");
    await expect(nativeIncarnation(setupPaths(agent).socket)).resolves.toBe(before);
  });

  async function pauseAfterSaving() {
    const executable = join(fixture.root, "paused-lock-gateway");
    const armed = join(fixture.root, "armed");
    const released = join(fixture.root, "released");
    const resume = join(fixture.root, "resume");
    await promisify(execFile)("/usr/bin/mkfifo", ["-m", "600", resume]);
    await writeFile(
      executable,
      [
        "#!/bin/sh",
        `if [ "$1" = --setup-lock ] && [ -f ${JSON.stringify(armed)} ]; then`,
        `  rm ${JSON.stringify(armed)}`,
        `  ${JSON.stringify(fixture.executable)} "$@" || exit $?`,
        `  : > ${JSON.stringify(released)}`,
        `  IFS= read -r ready < ${JSON.stringify(resume)}`,
        "  exit 0",
        "fi",
        `exec ${JSON.stringify(fixture.executable)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o500 },
    );
    host = extensionHost({
      backend: { acquire: async () => executable },
      description: "Native fixture with a paused lock release",
    });
    return { armed, released, resume };
  }

  async function reviseGatewayAfterSave() {
    const config = await loadConfiguration(agent);
    if (config === undefined) {
      throw new Error("No fixture adapter config");
    }
    const setup = requireSetup(await readManaged(agent, config));
    const plan = localPlan(
      { ...defaultChoices(config.machineId), label: config.label },
      config.socketPath,
    );
    await saveOwnedPlan(
      agent,
      setup,
      { ...plan, gateway: { ...plan.gateway, policies: [] } },
      true,
    );
  }

  test("Apply cannot activate a different config committed immediately after its own save", async () => {
    const boundary = await pauseAfterSaving();
    await localSetup(host);
    const before = await nativeIncarnation(setupPaths(agent).socket);
    await writeFile(boundary.armed, "", { mode: 0o600 });
    const applying = relabel(host);
    await nativeUntil(async () => existsSync(boundary.released));
    try {
      await reviseGatewayAfterSave();
    } finally {
      await writeFile(boundary.resume, "continue\n");
    }
    const messages = await applying;
    expect(messages.join("\n")).toContain("The saved settings changed");
    await expect(nativeIncarnation(setupPaths(agent).socket)).resolves.toBe(before);
  });

  test("Activate joins an already-live rename without shutting that gateway down again", async () => {
    const { peer } = await localSetup(host);
    const paths = setupPaths(agent);
    const old = await readFile(paths.gateway);
    const retired = join(fixture.root, "old-fixture.json");
    await writeFile(retired, old, { mode: 0o600 });
    await saveFromAnotherPi("renamed-machine", "Renamed fixture");
    await promisify(execFile)(fixture.executable, ["--request-restart", retired]);
    await nativeUntil(async () => !existsSync(paths.socket));

    const other = extensionHost();
    try {
      await other.event("session_start");
      const newPeer = await connected(other);
      const live = await nativeIncarnation(paths.socket);
      const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
      expect(messages.join("\n")).toContain("Saved configuration activated");
      await expect(nativeIncarnation(paths.socket)).resolves.toBe(live);
      await expect(connected(other)).resolves.toStrictEqual(newPeer);
      const after = await connected(host);
      expect(after).toMatchObject({ machineId: "renamed-machine", sessionId: peer.sessionId });
      expect(after.runtimeNonce).not.toBe(peer.runtimeNonce);
    } finally {
      await other.event("session_shutdown");
    }
  }, 30_000);

  test("Activate reuses the runtime that already has the reviewed settings", async () => {
    const { peer } = await localSetup(host);
    const before = await nativeIncarnation(setupPaths(agent).socket);
    const result = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(result.join(" ")).toContain("Saved configuration activated");
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await expect(nativeIncarnation(setupPaths(agent).socket)).resolves.toBe(before);
  });

  test.each(["label", "scope"] as const)(
    "Activate joins an already-live same-name %s change",
    async (edit) => {
      const { peer } = await localSetup(host);
      const paths = setupPaths(agent);
      const { scope, label } = reviewedEdit(edit, peer.machineId);
      await saveFromAnotherPi(peer.machineId, label, scope);
      const other = extensionHost();
      try {
        await prepareLiveSettings(paths, other, edit);
        const live = await nativeIncarnation(paths.socket);
        const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
        expect(messages.join("\n")).toContain("Saved configuration activated");
        await expect(nativeIncarnation(paths.socket)).resolves.toBe(live);
        const activated = await connected(host);
        expect(activated.runtimeNonce).not.toBe(peer.runtimeNonce);
        expect(activated).toMatchObject({ machineId: peer.machineId, sessionId: peer.sessionId });
        const status = await host.command("status");
        expect(status.join("\n")).toContain(scope);
        expect(JSON.stringify(await host.tool("peers_list", {}))).toContain(label);
      } finally {
        await other.event("session_shutdown");
      }
    },
    30_000,
  );

  async function prepareLiveSettings(
    paths: ReturnType<typeof setupPaths>,
    other: ReturnType<typeof extensionHost>,
    edit: "label" | "scope",
  ) {
    if (edit === "scope") {
      await promisify(execFile)(fixture.executable, ["--request-restart", paths.gateway]);
      await nativeUntil(async () => !existsSync(paths.socket));
      await other.event("session_start");
      await connected(other);
    }
  }

  test("setup verification publishes no synthetic collaboration peer", async () => {
    await localSetup(host);
    const events: Array<Extract<Frame, { op: "roster.event" }>["event"]> = [];
    const deadline = performance.now() + 5000;
    const observer = await connectTransport({
      socketPath: setupPaths(agent).socket,
      deadline,
      incoming: () => {
        throw new Error("Unexpected collaboration request");
      },
      event: ({ event }) => {
        events.push(event);
      },
      link: () => undefined,
      disconnected: () => undefined,
      validateReply: () => undefined,
    });
    try {
      const register = await observer.request(
        {
          v: 2,
          op: "register",
          rid: freshId(),
          sessionId: freshId(),
          runtimeNonce: freshId(),
          scopeIds: ["local"],
          label: "observer",
        },
        deadline,
      );
      expect(register.outcome.tag).toBe("ok");
      const discover = await observer.request(
        { v: 2, op: "discover", rid: freshId(), scopeIds: ["local"], watch: true },
        deadline,
      );
      expect(discover.outcome.tag).toBe("ok");
      await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
      expect(upsertedLabels(events)).not.toContain("Setup restart check");
    } finally {
      observer.close();
    }
  });

  test("busy Pi refuses reviewed replacement after staging and retains its original nonce", async () => {
    const before = await localSetup(host);
    host.setIdle(false);
    const messages = await relabel(host);
    expect(messages.join("\n")).toContain("is busy and was not replaced");
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
  });
  test("link and unlink save their Tailscale settings and reconnect under the same machine name", async () => {
    host = extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Explicit immutable native TEST fixture",
      tailscale: fixture.tailscale,
    });
    await host.command("setup", ["Local only — no remote connections (recommended)", "APPLY"]);
    const before = await connected(host);
    const messages = await host.command("setup", [
      "Link a remote computer",
      "Connection=Connect to another computer",
      `Other computer=${TAILNET.other}`,
      "APPLY",
    ]);
    expect(messages.join("\n")).toContain("Linked over Tailscale");
    const gateway = decodeGateway(parseJson(await readFile(setupPaths(agent).gateway)));
    expect(gateway.remote).toStrictEqual({
      endpoint: { mode: "connect", address: `${TAILNET.otherAddress}:7443` },
      tailscale: fixture.tailscale,
    });
    const linked = await connected(host);
    expect(linked.machineId).toBe(before.machineId);
    expect(linked.runtimeNonce).not.toBe(before.runtimeNonce);
    const unlinked = await host.command("setup", ["Remove the remote link", "APPLY"]);
    expect(unlinked.join("\n")).toContain("Remote link removed");
    const after = await connected(host);
    expect(after.machineId).toBe(before.machineId);
    expect(after.runtimeNonce).not.toBe(linked.runtimeNonce);
  });
  test("reset with nothing configured says so without asking for Apply or writing", async () => {
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Nothing to reset");
    expect(host.unusedAnswers()).toBe(1);
    expect(messages.join("\n")).not.toContain("Reset refused");
    expect(existsSync(setupPaths(agent).directory)).toBe(false);
    const status = await host.command("status");
    expect(status.join("\n")).toContain("not enabled");
  });
  test("reset treats a pi-peers path that is a regular file as nothing to reset", async () => {
    await mkdir(agent, { recursive: true });
    await writeFile(join(agent, "pi-peers"), "not a directory\n");
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Nothing to reset");
  });
  test("a corrupt reset ledger is refused without quoting its content", async () => {
    const before = await localSetup(host);
    await writeFile(
      join(setupPaths(agent).directory, "reset.json"),
      '{"path": /Users/secret-owner/private}',
      { mode: 0o600 },
    );
    const replies = await host.command("reset", ["APPLY"]);
    const messages = replies.join("\n");
    expect(messages).toContain("Reset failed: the record of an earlier reset is damaged");
    expect(messages).toContain("Nothing was turned off");
    expect(messages).not.toContain("secret-owner");
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
  });
  test("reset cancellation keeps current runtime; approved reset disables participation and disposes it", async () => {
    const before = await localSetup(host);
    await host.command("reset", ["Back"]);
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Peers turned off");
    expect(existsSync(setupPaths(agent).adapter)).toBe(false);
    await nativeUntil(async () => !existsSync(setupPaths(agent).socket));
    const status = await host.command("status");
    expect(status.join("\n")).toContain("participation disabled");
  });
  test("changed owned configuration makes reset refuse before closing the existing runtime", async () => {
    const before = await localSetup(host);
    const path = setupPaths(agent).adapter;
    const bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from("\n")]));
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Reset failed: pi-peers.json was edited by hand");
    expect(messages.join("\n")).toContain("Nothing was turned off");
    await expect(connected(host)).resolves.toStrictEqual(before.peer);
  });
  test("already-disabled interrupted reset failure still truthfully disposes this runtime", async () => {
    await localSetup(host);
    const paths = setupPaths(agent);
    const adapter = await readFile(paths.adapter);
    const backup = `${paths.adapter}.disabled-fixture`;
    await rename(paths.adapter, backup);
    await writeFile(
      join(paths.directory, "reset.json"),
      JSON.stringify([
        { path: paths.adapter, backup, sha256: digest(adapter) },
        {
          path: paths.gateway,
          backup: `${paths.gateway}.disabled-fixture`,
          sha256: "0".repeat(64),
        },
      ]),
      { mode: 0o600 },
    );
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Reset failed: peers is off, but cleanup did not finish");
    expect(existsSync(paths.adapter)).toBe(false);
    await nativeUntil(async () => !existsSync(paths.socket));
    const status = await host.command("status");
    expect(status.join("\n")).toContain("participation disabled");
  });
});

const nativeEdits = ["same", "rename", "maximum"] as const;

function nativeInputs(tc: TestCase) {
  const machine = fromRegex("[a-z][a-z0-9-]{0,31}");
  const original = tc.draw(machine);
  const suffix = tc.draw(machine);
  const edit = tc.draw(sampledFrom(nativeEdits));
  const changed = edit === "maximum" ? suffix.padEnd(32, "z") : suffix;
  const leading = original.startsWith("a") ? "b" : "a";
  const different = changed === original ? `${leading}${changed.slice(1)}` : changed;
  const saved = edit === "same" ? original : different;
  const otherSession = tc.draw(booleans());
  const activate = tc.draw(integers({ minValue: 1, maxValue: 2 }));
  tc.note(JSON.stringify({ original, saved, edit, otherSession, activate }));

  return { original, saved, edit, otherSession, activate };
}

type NativeWalk = {
  original: string;
  saved: string;
  sends: Array<{ expected: string; path: string }>;
  results: Array<Array<string>>;
  reopened: string;
  gatewayPath: string;
};

async function activateTimes(
  host: ReturnType<typeof extensionHost>,
  count: number,
): Promise<Array<Array<string>>> {
  if (count === 0) {
    return [];
  }
  const outcome = await host.command("setup", ["Activate saved configuration", "APPLY"]);

  return [outcome, ...(await activateTimes(host, count - 1))];
}

async function nativeSetupWalk(input: ReturnType<typeof nativeInputs>): Promise<NativeWalk> {
  const fixture = await nativeFixture();
  const agent = join(fixture.root, "agent");
  vi.stubEnv("HOME", fixture.root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const paths = setupPaths(agent);
  const sends: NativeWalk["sends"] = [];
  const description = "Generated real gateway fixture";
  const backend = { acquire: async () => fixture.executable };
  const host = extensionHost({
    backend,
    description,
    restart: async (record, locked) => {
      const config = decodeGateway(parseJson(await readFile(record.gatewayPath)));
      sends.push({ expected: config.machineId, path: record.gatewayPath });

      return requestManagedRestart(record, locked);
    },
  });
  const other = extensionHost({ backend, description });

  try {
    await host.command("setup", [`Machine=${input.original}`, "APPLY"]);
    await connected(host);
    if (input.otherSession) {
      await other.event("session_start");
      await connected(other);
    }
    const apply = await host.command("setup", [
      `Machine=${input.saved}`,
      "Label=Reviewed",
      "APPLY",
    ]);
    const activations = await activateTimes(host, input.activate);
    await Promise.all([host.event("session_shutdown"), other.event("session_shutdown")]);
    await nativeUntil(async () => !existsSync(paths.socket));
    await host.event("session_start");
    const reopened = await connected(host);

    return {
      ...input,
      sends,
      results: [apply, ...activations],
      reopened: reopened.machineId,
      gatewayPath: paths.gateway,
    };
  } finally {
    await Promise.all([host.event("session_shutdown"), other.event("session_shutdown")]);
    await nativeUntil(async () => !existsSync(paths.socket));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

function assertNativeBinding(walk: NativeWalk): void {
  const expected =
    walk.saved === walk.original ? [{ expected: walk.original, path: walk.gatewayPath }] : [];
  expect(walk.sends).toStrictEqual(expected);
}

function assertNativeOutcome(walk: NativeWalk): void {
  const [applied, ...activated] = walk.results.map((messages) => messages.join("\n"));
  if (walk.saved === walk.original) {
    expect(applied).toContain(`Settings changed — connected as ${walk.saved}`);
    for (const outcome of activated) {
      expect(outcome).toContain("Saved configuration activated");
    }
  } else {
    for (const result of [applied, ...activated]) {
      expect(result).toContain(
        `Running machine ID: ${walk.original}; saved machine ID: ${walk.saved}`,
      );
      expect(result).toContain("Close all Pi sessions using this socket");
      expect(result).toContain("reopen Pi");
      expect(result).not.toContain("did not confirm the restart");
    }
  }
}

function assertNativeReopen(walk: NativeWalk): void {
  expect(walk.reopened).toBe(walk.saved);
}

const nativeProperties = [
  ["native restart dispatch is machine-bound and a rename does not dispatch", assertNativeBinding],
  ["native Apply and Activate finish with actionable rename outcomes", assertNativeOutcome],
  ["native close and reopen converges to the generated saved machine", assertNativeReopen],
] as const;

describe("native managed setup properties", () => {
  test.each(nativeProperties)(
    "%s",
    { timeout: propertyTimeout(190_000, 18) },
    async (_name, check) => {
      const reached = await reachRun(propertySettings(18), nativeEdits, async (tc, hit) => {
        const input = nativeInputs(tc);
        check(await nativeSetupWalk(input));
        hit(input.edit);
      });
      expect(reached.size).toBe(nativeEdits.length);
    },
  );
});

const admissionFailures = ["closed during register", "full"] as const;
type AdmissionFailure = (typeof admissionFailures)[number];

function admissionInput(socket: Socket, receive: (frame: Frame) => void): void {
  let bytes = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    while (bytes.length >= 4) {
      const end = 4 + frameBodyLength(bytes.subarray(0, 4));
      if (bytes.length < end) {
        return;
      }

      receive(decodeFrame(bytes.subarray(0, end), "local-client"));
      bytes = Buffer.from(bytes.subarray(end));
    }
  });
}

function failedRegistration(socket: Socket, rid: string, failure: AdmissionFailure): void {
  if (failure === "closed during register") {
    socket.destroy();
  } else {
    socket.write(
      encodeFrame(
        {
          v: 2,
          op: "result",
          rid,
          forOp: "register",
          outcome: { tag: "error", code: "overloaded", resource: "registrations" },
        },
        "adapter-delivery",
      ),
    );
  }
}

function admissionFixture(machineId: string, failure: AdmissionFailure) {
  const sockets = new Set<Socket>();
  const witnessed = Promise.withResolvers<{
    socket: Socket;
    frame: Extract<Frame, { op: "register" }>;
  }>();
  const rejected: Array<string> = [];
  let first = true;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    admissionInput(socket, (frame) => {
      if (frame.op !== "register") {
        return;
      }
      if (!first) {
        rejected.push(frame.runtimeNonce);
        failedRegistration(socket, frame.rid, failure);

        return;
      }

      first = false;
      const peer = { machineId, sessionId: frame.sessionId, runtimeNonce: frame.runtimeNonce };
      socket.write(
        encodeFrame(
          {
            v: 2,
            op: "result",
            rid: frame.rid,
            forOp: "register",
            outcome: { tag: "ok", value: { peer, scopeIds: frame.scopeIds } },
          },
          "adapter-delivery",
        ),
      );
      witnessed.resolve({ socket, frame });
    });
  });
  return { server, sockets, witnessed: witnessed.promise, rejected };
}

async function seedUnread(
  host: ReturnType<typeof extensionHost>,
  gateway: ReturnType<typeof admissionFixture>,
  serial: number,
) {
  const old = await connected(host);
  const { socket } = await gateway.witnessed;
  const from = { machineId: old.machineId, sessionId: "sender", runtimeNonce: freshId() };
  const delivery = {
    ...wireDelivery(serial, { kind: "request" }),
    to: old,
    from,
    scopeId: "local",
  };
  socket.write(encodeFrame(delivery, "adapter-delivery"));
  await nativeUntil(async () => {
    const status = await host.command("status");

    return status.join("\n").includes("Inbox: 1 messages");
  });

  return old;
}

const quickAdmissionRuntime: typeof createAdapterRuntime = async (
  config,
  peer,
  pi,
  context,
  ensure,
) => {
  const session = new AdapterSession(
    config,
    peer,
    pi,
    context,
    () => undefined,
    ensure,
    async () => undefined,
  );
  void session.start();

  return {
    session,
    dispose: async () => {
      session.close();
    },
  };
};

async function failedAdmissionKeepsInbox(tc: TestCase, hit: (label: AdmissionFailure) => void) {
  const failure = tc.draw(sampledFrom(admissionFailures));
  const machineId = tc.draw(fromRegex("[a-z][a-z0-9-]{0,31}"));
  const serial = tc.draw(integers({ minValue: 1, maxValue: 10_000 }));
  const fixture = await nativeFixture();
  const agent = join(fixture.root, "agent");
  vi.stubEnv("HOME", fixture.root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  const host = extensionHost({
    backend: { acquire: async () => fixture.executable },
    description: "Rejected admission fixture",
    runtime: quickAdmissionRuntime,
  });
  const gateway = admissionFixture(machineId, failure);
  try {
    const paths = setupPaths(agent);
    const current = localPlan({ ...defaultChoices(machineId), machineId }, paths.socket);
    const setup = await applyLocal(
      agent,
      current,
      { acquire: async () => fixture.executable },
      () => undefined,
    );
    await new Promise<void>((resolve) => {
      gateway.server.listen(paths.socket, resolve);
    });
    await host.event("session_start");
    const previous = await seedUnread(host, gateway, serial);
    await saveOwnedPlan(
      agent,
      setup,
      localPlan({ ...current.choices, label: `New ${String(serial)}` }, paths.socket),
      true,
    );
    const outcome = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(outcome.join(" ")).not.toContain("Saved configuration activated");
    expect(gateway.rejected).not.toHaveLength(0);
    expect(gateway.rejected).not.toContain(previous.runtimeNonce);
    const status = await host.command("status");
    expect(identity(status)).toStrictEqual(previous);
    expect(status.join("\n")).toContain("Inbox: 1 messages");
    hit(failure);
  } finally {
    await host.event("session_shutdown");
    for (const socket of gateway.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      gateway.server.close(() => {
        resolve();
      });
    });
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

describe("guarded admission failure", () => {
  test(
    "Activate preserves the old identity and inbox on a closed or full registration",
    { timeout: propertyTimeout(60_000, 50) },
    async () => {
      await reachRun(propertySettings(50), admissionFailures, failedAdmissionKeepsInbox);
    },
  );
});
