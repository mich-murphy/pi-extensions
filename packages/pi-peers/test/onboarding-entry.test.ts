import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadConfiguration } from "../adapter/config.js";
import { connectTransport, freshId } from "../adapter/transport.js";
import { readManaged, setupPaths } from "../onboarding/backend.js";
import { digest } from "../onboarding/files.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import type { ManagedSetup } from "../onboarding/managed.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import type { Frame } from "../protocol/schema.js";
import { connected, extensionHost } from "./onboarding-extension-fixture.js";
import {
  nativeIncarnation,
  nativeUntil,
  seedManagedFixture,
  stopManagedFixture,
  TAILNET,
  tailscaleFixture,
  writeStoppableGateway,
} from "./onboarding-fixtures.js";

function requireSetup(setup: ManagedSetup | undefined): ManagedSetup {
  if (setup === undefined) {
    throw new Error("No managed record after fixture Apply");
  }
  return setup;
}

function upsertedLabels(events: ReadonlyArray<Extract<Frame, { op: "roster.event" }>["event"]>) {
  return events.flatMap((event) => (event.tag === "upsert" ? [event.peer.label] : []));
}

async function relabel(host: ReturnType<typeof extensionHost>) {
  return host.command("setup", ["Label=Relabelled", "APPLY"]);
}

describe("default extension factory native setup/upgrade/reset wiring", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  let host: ReturnType<typeof extensionHost>;
  beforeEach(async () => {
    const native = await tailscaleFixture(defaultChoices(hostname()).machineId);
    const executable = join(native.root, "stoppable-gateway");
    await writeStoppableGateway(executable, native.executable);
    fixture = { ...native, executable };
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
    await stopManagedFixture(setupPaths(agent));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
  async function startLocal(executable = fixture.executable) {
    const paths = setupPaths(agent);
    const selected = localPlan(defaultChoices(hostname()), paths.socket);
    await seedManagedFixture(agent, selected, executable);
    await host.event("session_start");
    return connected(host);
  }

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
    await host.command("setup", ["Local only — no remote connections (recommended)", "APPLY"]);
    const before = await connected(host);
    expect(host.entries).toContain("peers-report");
    const kept = await host.command("setup", ["Keep and reconnect"]);
    expect(kept.join(" ")).toContain("Reconnected with this Pi’s current settings");
    await expect(connected(host)).resolves.toStrictEqual(before);
    const paths = setupPaths(agent);
    const socket = await nativeIncarnation(paths.socket);
    const activated = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(activated.join(" ")).toContain("Saved configuration activated");
    await expect(connected(host)).resolves.toStrictEqual(before);
    await expect(nativeIncarnation(paths.socket)).resolves.toBe(socket);
    await host.command("setup", ["Link a remote computer", "Back", "Back"]);
    await expect(connected(host)).resolves.toStrictEqual(before);
    const messages = await relabel(host);
    expect(messages.join("\n")).toContain("Settings changed");
    const after = await connected(host);
    expect(after.runtimeNonce).not.toBe(before.runtimeNonce);
    expect(after.machineId).toBe(before.machineId);
    expect(after.sessionId).toBe(before.sessionId);
  });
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
    return { controls, executable };
  }

  test("neither Apply nor Activate restarts a live gateway under the old name", async () => {
    const { controls, executable } = await tracedGateway();
    const peer = await startLocal(executable);
    const paths = setupPaths(agent);
    const socket = await nativeIncarnation(paths.socket);
    const renameNotice = `Running machine ID: ${peer.machineId}; saved machine ID: renamed-machine`;
    const messages = await host.command("setup", ["Machine=renamed-machine", "APPLY"]);
    expect(messages.join("\n")).toContain(renameNotice);
    expect(messages.join("\n")).toContain(
      "Close all Pi sessions using this socket, including this one",
    );
    await expect(nativeIncarnation(paths.socket)).resolves.toBe(socket);
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await expect(readFile(controls, "utf8")).resolves.toBe("");
    expect(decodeGateway(parseJson(await readFile(paths.gateway))).machineId).toBe(
      "renamed-machine",
    );

    const activation = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(activation.join("\n")).toContain(renameNotice);
    expect(activation.join("\n")).toContain("No restart was sent");
    await expect(nativeIncarnation(paths.socket)).resolves.toBe(socket);
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await expect(readFile(controls, "utf8")).resolves.toBe("");

    await host.event("session_shutdown");
    await nativeUntil(async () => !existsSync(paths.socket));
    await host.event("session_start");
    await expect(connected(host)).resolves.toMatchObject({ machineId: "renamed-machine" });
    await expect(nativeIncarnation(paths.socket)).resolves.not.toBe(socket);
  });

  test("a same-name scope edit restarts once with the reviewed configuration", async () => {
    const { controls, executable } = await tracedGateway();
    const peer = await startLocal(executable);
    const paths = setupPaths(agent);
    const before = await nativeIncarnation(paths.socket);
    const messages = await host.command("setup", ["Scope=reviewed-scope", "APPLY"]);
    expect(messages.join("\n")).toContain(`Settings changed — connected as ${peer.machineId}`);
    await expect(nativeIncarnation(paths.socket)).resolves.not.toBe(before);
    const after = await connected(host);
    expect(after).toMatchObject({ machineId: peer.machineId, sessionId: peer.sessionId });
    expect(after.runtimeNonce).not.toBe(peer.runtimeNonce);

    const live = await nativeIncarnation(paths.socket);
    const activation = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(activation.join("\n")).toContain("Saved configuration activated");
    await expect(nativeIncarnation(paths.socket)).resolves.toBe(live);
    await expect(connected(host)).resolves.toStrictEqual(after);
    await expect(readFile(controls, "utf8")).resolves.toBe(`${paths.gateway}\n`);
  });

  test("Activate without a known running identity can join but cannot restart", async () => {
    const { controls, executable } = await tracedGateway();
    const peer = await startLocal(executable);
    const A = setupPaths(agent);
    const before = await nativeIncarnation(A.socket);
    const otherAgent = join(fixture.root, "other-agent");
    const other = extensionHost();
    await seedManagedFixture(
      otherAgent,
      localPlan(defaultChoices(peer.machineId), A.socket),
      executable,
    );
    await expect(readFile(setupPaths(otherAgent).gateway)).resolves.toStrictEqual(
      await readFile(A.gateway),
    );
    vi.stubEnv("PI_CODING_AGENT_DIR", otherAgent);
    try {
      const messages = await other.command("setup", ["Activate saved configuration", "APPLY"]);
      expect(messages.join("\n")).toContain("Saved configuration activated");
      await expect(connected(other)).resolves.toMatchObject({ machineId: peer.machineId });
      await expect(readFile(controls, "utf8")).resolves.toBe("");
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

  async function refuseInterveningActivation(machineId: string, socket: string | undefined) {
    const concurrentSave = vi.fn<() => Promise<void>>(async () =>
      saveFromAnotherPi(machineId, "Concurrent edit"),
    );
    host.beforeActivation(concurrentSave);
    const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(concurrentSave).toHaveBeenCalledOnce();
    expect(messages.join("\n")).toContain("the saved settings changed");
    await expect(nativeIncarnation(setupPaths(agent).socket)).resolves.toBe(socket);
  }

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
    return { armed, released, resume, executable };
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

  test("Activate and Apply refuse saves from another Pi at the review and commit boundaries", async () => {
    const boundary = await pauseAfterSaving();
    const peer = await startLocal(boundary.executable);
    const before = await nativeIncarnation(setupPaths(agent).socket);
    await refuseInterveningActivation(peer.machineId, before);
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
    const peer = await startLocal();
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

  async function activateLiveSettings(
    peer: Awaited<ReturnType<typeof connected>>,
    scope: string,
    label: string,
  ) {
    const socket = setupPaths(agent).socket;
    const live = await nativeIncarnation(socket);
    const messages = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(messages.join("\n")).toContain("Saved configuration activated");
    await expect(nativeIncarnation(socket)).resolves.toBe(live);
    const activated = await connected(host);
    expect(activated.runtimeNonce).not.toBe(peer.runtimeNonce);
    expect(activated).toMatchObject({ machineId: peer.machineId, sessionId: peer.sessionId });
    const status = await host.command("status");
    expect(status.join("\n")).toContain(scope);
    expect(JSON.stringify(await host.tool("peers_list", {}))).toContain(label);
    return activated;
  }

  test("Activate joins both an already-live label and an already-live scope change", async () => {
    const peer = await startLocal();
    const paths = setupPaths(agent);
    const label = "Reviewed label";
    await saveFromAnotherPi(peer.machineId, label);
    const relabelled = await activateLiveSettings(peer, "local", label);

    await saveFromAnotherPi(peer.machineId, label, "new-scope");
    await promisify(execFile)(fixture.executable, ["--request-restart", paths.gateway]);
    await nativeUntil(async () => !existsSync(paths.socket));
    const other = extensionHost();
    try {
      await other.event("session_start");
      const participant = await connected(other);
      await activateLiveSettings(relabelled, "new-scope", label);
      await expect(connected(other)).resolves.toStrictEqual(participant);
    } finally {
      await other.event("session_shutdown");
    }
  }, 30_000);

  test("setup verification publishes no synthetic collaboration peer", async () => {
    await startLocal();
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

  test("a busy Pi keeps its runtime, then an idle label Apply keeps the shared gateway", async () => {
    const peer = await startLocal();
    host.setIdle(false);
    const busy = await relabel(host);
    expect(busy.join("\n")).toContain("is busy and was not replaced");
    await expect(connected(host)).resolves.toStrictEqual(peer);
    host.setIdle(true);

    const other = extensionHost();
    try {
      await other.event("session_start");
      const participant = await connected(other);
      const socket = setupPaths(agent).socket;
      const before = await nativeIncarnation(socket);
      const messages = await host.command("setup", ["Label=Shared label", "APPLY"]);
      const after = await connected(host);
      expect(messages.join(" ")).toContain("Settings changed");
      expect(after.runtimeNonce).not.toBe(peer.runtimeNonce);
      await expect(nativeIncarnation(socket)).resolves.toBe(before);
      await expect(connected(other)).resolves.toStrictEqual(participant);
    } finally {
      await other.event("session_shutdown");
    }
  });

  test("Link keeps its grant after an unconfirmed restart, and Link and Unlink keep the machine name", async () => {
    const restart = vi.fn<typeof requestManagedRestart>(requestManagedRestart);
    host = extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Explicit immutable native TEST fixture",
      tailscale: fixture.tailscale,
      restart,
    });
    const before = await startLocal();
    const link = [
      "Link a remote computer",
      "Connection=Connect to another computer",
      `Other computer=${TAILNET.other}`,
      "APPLY",
    ];
    restart.mockImplementationOnce(async (setup, locked) => {
      const ack = await requestManagedRestart(setup, locked);
      expect(ack).toBe("acknowledged");
      return "uncertain";
    });
    const messages = await host.command("setup", link);
    const summary = messages.join(" ");
    expect(summary).toContain("Linked over Tailscale");
    expect(summary).toContain("No second request was sent.");
    expect(summary).toContain("grant");
    expect(summary).toContain("Then link the other computer the same way and choose Doctor");
    expect(restart).toHaveBeenCalledOnce();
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
  async function refuseBrokenResetLedger(
    peer: Awaited<ReturnType<typeof connected>>,
    content: string,
  ) {
    const ledger = join(setupPaths(agent).directory, "reset.json");
    await writeFile(ledger, content, { mode: 0o600 });
    const replies = await host.command("reset", ["APPLY"]);
    const messages = replies.join("\n");
    expect(messages).toContain("Reset failed: the record of an earlier reset is damaged");
    expect(messages).toContain("Nothing was turned off");
    expect(messages).not.toContain("secret-owner");
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await rm(ledger);
  }

  async function refuseEditedResetConfig(peer: Awaited<ReturnType<typeof connected>>) {
    const path = setupPaths(agent).adapter;
    const bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from("\n")]));
    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Reset failed: pi-peers.json was edited by hand");
    expect(messages.join("\n")).toContain("Nothing was turned off");
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await writeFile(path, bytes);
  }

  test("refused and cancelled resets keep the runtime; an approved reset disposes it", async () => {
    const peer = await startLocal();
    await host.command("reset", ["Back"]);
    await expect(connected(host)).resolves.toStrictEqual(peer);
    await refuseBrokenResetLedger(peer, '{"path": /Users/secret-owner/private}');
    await refuseBrokenResetLedger(peer, "[]");
    await refuseEditedResetConfig(peer);

    const messages = await host.command("reset", ["APPLY"]);
    expect(messages.join("\n")).toContain("Peers turned off");
    expect(existsSync(setupPaths(agent).adapter)).toBe(false);
    await nativeUntil(async () => !existsSync(setupPaths(agent).socket));
    const status = await host.command("status");
    expect(status.join("\n")).toContain("participation disabled");
  });
  test("already-disabled interrupted reset failure still truthfully disposes this runtime", async () => {
    await startLocal();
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
