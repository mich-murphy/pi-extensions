import { readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { describe, expect, test, vi } from "vitest";
import { executableDigest, resetLocal, setupPaths } from "../../onboarding/backend.js";
import { pinnedGatewayVersion, gatewayCatalog } from "../../onboarding/catalog.js";
import { digest } from "../../onboarding/files.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { Restart } from "../../onboarding/route.js";
import { parseJson } from "../../onboarding/schema.js";
import {
  offline,
  runtimeRecorder,
  hostFor,
  accept,
  attach,
  status,
  inOrder,
  waitFailure,
  required,
  action,
  admission,
  recordAt,
  activate,
  expectAdmission,
} from "./live-support.js";
import type { Host, Socket, Seed } from "./live-support.js";
import { gatewayStub, sandbox, seedManaged, wirePeer } from "./support.js";
import type { Sandbox } from "./support.js";

type ApplyContext = {
  socket: Socket;
  before: number;
  apply: Awaited<ReturnType<typeof action>>;
  paths: Seed["paths"];
  original: Awaited<ReturnType<typeof attach>>;
  host: Host;
  restarts: number;
  machine: string;
  label: string;
  scopes: ReadonlyArray<string>;
  activations: number;
  restart: ReturnType<typeof vi.fn<Restart>>;
};

async function participantAt(participant: boolean, box: Sandbox, socket: Socket, seed: Seed) {
  return participant
    ? attach(hostFor(box, { sessionId: "another-pi" }), socket, 1, seed)
    : undefined;
}

function wireLabel(label: string, original: string) {
  return label === "dev-02" ? original : / · Reviewed$/u;
}

async function admittedApply({
  socket,
  before,
  apply,
  paths,
  original,
  host,
  restarts,
  machine,
  label,
  scopes,
  activations,
  restart,
}: ApplyContext) {
  const candidate = await admission(socket, before, apply.done);
  const saved = await recordAt(paths);
  expect(candidate.frame).toMatchObject({
    sessionId: original.peer.sessionId,
    expectedConfigSha256: saved.gatewaySha256,
    scopeIds: scopes,
  });
  expect(parseJson(await readFile(paths.adapter, "utf8"))).toMatchObject({ label });
  expect(candidate.frame.label).toMatch(wireLabel(label, original.frame.label));
  expect(candidate.frame.runtimeNonce).not.toBe(original.peer.runtimeNonce);
  await expect(status(host)).resolves.toContain(`nonce=${original.peer.runtimeNonce}`);
  expect(restart).toHaveBeenCalledTimes(restarts);
  const active = accept(candidate, machine);
  await expect(apply.outcome()).resolves.toMatchObject({
    ok: true,
    headline: "✓ Settings changed — connected as dev-02",
  });
  await original.connection.closed;
  await inOrder(
    Array.from({ length: activations }, (_, index) => before + index + 1),
    async (index) => {
      const followUp = await action(host, activate);
      const joining = await expectAdmission(socket, index, followUp.done, {
        hash: saved.gatewaySha256,
        nonce: active.runtimeNonce,
        scopes,
      });
      accept(joining, machine);
      await expect(followUp.outcome()).resolves.toMatchObject({
        ok: true,
        headline: "✓ Saved configuration activated",
      });
      expect(restart).toHaveBeenCalledTimes(restarts);
    },
  );
  expect(socket.frames).toHaveLength(before + activations + 1);
}

async function pendingRename({
  apply,
  machine,
  host,
  original,
  activations,
  socket,
  before,
  paths,
}: ApplyContext) {
  const checkRename = async (work: typeof apply) => {
    const result = await work.outcome();
    expect(result).toMatchObject({
      ok: false,
      headline: expect.stringContaining("Settings saved but not active yet") as unknown,
    });
    expect(result.next).toContain(`Running machine ID: dev-02; saved machine ID: ${machine}`);
    expect(result.next).toContain("No restart was sent.");
    expect(result.next).toContain("Close all Pi sessions using this socket");
    expect(result.next).toContain("reopen Pi");
    expect(result.next).not.toContain("did not confirm");
    await expect(status(host)).resolves.toContain(`nonce=${original.peer.runtimeNonce}`);
  };
  await checkRename(apply);
  await inOrder(Array.from({ length: activations }), async () => {
    await checkRename(await action(host, activate));
  });
  expect(socket.frames).toHaveLength(before);
  expect(parseJson(await readFile(paths.adapter, "utf8"))).toMatchObject({
    machineId: machine,
    label: "Reviewed",
  });
}

async function narrowedAdmission({
  paths,
  host,
  runtimes,
  socket,
  current,
  survivorHost,
  survivor,
  machine,
}: {
  paths: Seed["paths"];
  host: Host;
  runtimes: ReturnType<typeof runtimeRecorder>;
  socket: Socket;
  current: ManagedSetup;
  survivorHost: Host;
  survivor: Awaited<ReturnType<typeof attach>>;
  machine: string;
}) {
  expect(parseJson(await readFile(paths.gateway, "utf8"))).toMatchObject({
    policies: [{ permissions: ["push"] }],
  });
  await host.start();
  const session = required(runtimes.sessions[0]);
  const waiting = waitFailure(session.reconnect());
  await inOrder(
    Array.from({ length: 6 }, (_, index) => index + 1),
    async (index) => {
      const candidate = await socket.registration(index);
      expect(candidate.frame.expectedConfigSha256).toBe(current.gatewaySha256);
      candidate.reply({ tag: "error", code: "config_mismatch" });
    },
  );
  await expect(waiting).resolves.toContain("unavailable");
  expect(session.status()).toMatchObject({ status: "activation_pending", scopes: [] });
  expect(socket.frames).toHaveLength(7);
  const survivorList = survivorHost.tools.run("peers_list", {});
  const { frame: discover } = await socket.frame(7);
  expect(discover).toMatchObject({ op: "discover", scopeIds: ["local"] });
  survivor.connection.send({
    v: 2,
    op: "result",
    forOp: "discover",
    rid: discover.rid,
    outcome: {
      tag: "ok",
      value: {
        peers: [{ peer: survivor.peer, label: "Survivor", scopeIds: ["local"] }],
        watching: false,
      },
    },
  });
  await expect(survivorList).resolves.toMatchObject({
    structuredContent: { ok: true, peers: [{ machine, self: true }] },
  });
  await survivorHost.shutdown();
  await survivor.connection.closed;
  const list = host.tools.run("peers_list", {});
  const joining = await socket.registration(7);
  expect(joining.frame.expectedConfigSha256).toBe(current.gatewaySha256);
  accept(joining, machine);
  const forbidden = await socket.frame(9);
  forbidden.connection.send({
    v: 2,
    op: "result",
    forOp: "discover",
    rid: forbidden.frame.rid,
    outcome: { tag: "error", code: "forbidden" },
  });
  await expect(list).resolves.toMatchObject({
    structuredContent: { ok: false, code: "forbidden" },
  });
}

describe("live gateway workflows", () => {
  test.each([
    {
      verify: admittedApply,
      name: "label only",
      choices: ["Label: dev-02", "Reviewed"],
      machine: "dev-02",
      scopes: ["local"],
      restarts: 0,
      participant: true,
      activations: 2,
    },
    {
      verify: admittedApply,
      name: "label and scope",
      choices: ["Label: dev-02", "Reviewed", "Scope: local", "reviewed-scope"],
      machine: "dev-02",
      scopes: ["reviewed-scope"],
      restarts: 1,
      participant: true,
      activations: 2,
    },
    {
      verify: admittedApply,
      name: "label and grant",
      choices: [
        "Label: dev-02",
        "Reviewed",
        "Permissions: 2 of 2 on",
        "discover: On — See that this session exists",
        "Back",
      ],
      machine: "dev-02",
      scopes: ["local"],
      restarts: 1,
      participant: false,
      activations: 1,
    },
    {
      verify: admittedApply,
      name: "scope only",
      choices: ["Scope: local", "reviewed-scope"],
      machine: "dev-02",
      label: "dev-02",
      scopes: ["reviewed-scope"],
      restarts: 1,
      participant: false,
      activations: 1,
    },
    {
      verify: admittedApply,
      name: "grant only",
      choices: ["Permissions: 2 of 2 on", "discover: On — See that this session exists", "Back"],
      machine: "dev-02",
      label: "dev-02",
      scopes: ["local"],
      restarts: 1,
      participant: false,
      activations: 1,
    },
    {
      verify: admittedApply,
      name: "scope and grant",
      choices: [
        "Scope: local",
        "reviewed-scope",
        "Permissions: 2 of 2 on",
        "discover: On — See that this session exists",
        "Back",
      ],
      machine: "dev-02",
      label: "dev-02",
      scopes: ["reviewed-scope"],
      restarts: 1,
      participant: false,
      activations: 1,
    },
    {
      verify: admittedApply,
      name: "label, scope and grant",
      choices: [
        "Label: dev-02",
        "Reviewed",
        "Scope: local",
        "reviewed-scope",
        "Permissions: 2 of 2 on",
        "discover: On — See that this session exists",
        "Back",
      ],
      machine: "dev-02",
      label: "Reviewed",
      scopes: ["reviewed-scope"],
      restarts: 1,
      participant: false,
      activations: 1,
    },
    {
      verify: pendingRename,
      name: "rename",
      choices: ["Label: dev-02", "Reviewed", "Machine: dev-02", "renamed-machine"],
      machine: "renamed-machine",
      scopes: ["local"],
      restarts: 0,
      participant: true,
      activations: 2,
    },
    {
      verify: pendingRename,
      name: "32-character rename",
      choices: ["Label: dev-02", "Reviewed", "Machine: dev-02", `r${"a".repeat(31)}`],
      machine: `r${"a".repeat(31)}`,
      scopes: ["local"],
      restarts: 0,
      participant: false,
      activations: 1,
    },
  ])(
    "Apply $name and subsequent Activates dispatch only the reviewed same-machine restart",
    async ({
      choices,
      machine,
      label = "Reviewed",
      scopes,
      restarts,
      participant,
      activations,
      verify,
    }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const paths = setupPaths(box.agentDir);
      const seed = await seedManaged(box, stub.executable, {
        plan: localPlan(defaultChoices("dev-02"), paths.socket),
      });
      const socket = await wirePeer(box, paths.socket);
      const restart = vi.fn<Restart>(async (reviewed, lock) => {
        expect(lock.aborted).toBe(false);
        expect(reviewed).toStrictEqual(await recordAt(paths));
        expect(reviewed.gatewayPath).toBe(paths.gateway);
        const gateway = await readFile(paths.gateway, "utf8");
        expect(digest(gateway)).toBe(reviewed.gatewaySha256);
        expect(parseJson(gateway)).toMatchObject({ machineId: "dev-02", scopeIds: scopes });
        return "acknowledged";
      });
      const host = hostFor(box, {
        setup: { backend: { acquire: offline }, description: "Sandbox", restart },
      });
      const original = await attach(host, socket, 0, seed);
      const companion = await participantAt(participant, box, socket, seed);
      const companionClosed = vi.fn<() => void>();
      void companion?.connection.closed.then(companionClosed);
      const before = 1 + Number(participant);
      const apply = await action(host, [...choices, "Apply: Ready", "Apply"]);
      await verify({
        socket,
        before,
        apply,
        paths,
        original,
        host,
        restarts,
        machine,
        label,
        scopes,
        activations,
        restart,
      });
      expect(restart).toHaveBeenCalledTimes(restarts);
      expect(companionClosed).not.toHaveBeenCalled();
      expect(socket.frames.every(({ frame }) => frame.op === "register")).toBe(true);
      expect(stub.calls().some(([flag]) => flag === "--request-restart")).toBe(false);
    },
  );

  test.each([
    ["acknowledged", "This Pi is connected.", "One machine-bound restart was acknowledged."],
    [
      "uncertain",
      "the restart was not confirmed. No second request was sent.",
      "Connected to the saved settings; the restart was not confirmed. No second request was sent.",
    ],
  ] as const)(
    "Update with %s restart reports installation but not a verified running version",
    async (ack, next, technical) => {
      const box = await sandbox();
      const oldHelper = await gatewayStub(box, { version: { release: "0.1.0" } });
      const pinned = required(pinnedGatewayVersion(gatewayCatalog));
      const newHelper = await gatewayStub(box, { version: { release: pinned } });
      const seed = await seedManaged(box, oldHelper.executable);
      const socket = await wirePeer(box, seed.paths.socket);
      const restart = vi.fn<Restart>(async (reviewed, lock) => {
        expect(lock.aborted).toBe(false);
        expect(reviewed).toStrictEqual({
          ...seed.setup,
          executable: newHelper.executable,
          executableSha256: await executableDigest(newHelper.executable),
        });
        expect(reviewed).toStrictEqual(await recordAt(seed.paths));
        return ack;
      });
      const acquire = vi.fn<() => Promise<string>>(async () => newHelper.executable);
      const host = hostFor(box, {
        setup: { backend: { acquire }, description: "Sandbox", restart },
      });
      const old = await attach(host, socket, 0, seed);
      const work = await action(host, ["Update gateway", "Update"]);
      const joining = await expectAdmission(socket, 1, work.done, {
        hash: seed.setup.gatewaySha256,
        nonce: old.peer.runtimeNonce,
      });
      accept(joining, "desk");
      const result = await work.outcome();
      expect(result).toMatchObject({
        ok: true,
        headline: `✓ Gateway ${pinned} installed`,
        next: expect.stringContaining(
          "The running gateway version could not be verified.",
        ) as unknown,
      });
      expect(result.next).toContain(next);
      expect(result.technical).toContain(technical);
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(restart).toHaveBeenCalledTimes(1);
      expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual(["register", "register"]);
      expect(digest(await readFile(seed.paths.gateway))).toBe(seed.setup.gatewaySha256);
      expect(digest(await readFile(seed.paths.adapter))).toBe(seed.setup.adapterSha256);
    },
  );

  test.each([
    { kind: "exact", edits: [], matches: true, verify: async () => undefined },
    {
      kind: "push only",
      edits: ["Permissions: 2 of 2 on", "discover: On — See that this session exists", "Back"],
      matches: false,
      verify: narrowedAdmission,
    },
  ])(
    "fresh Apply after Reset leaves an unwitnessed running gateway alone ($kind settings)",
    async ({ edits, matches, verify }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const choices = defaultChoices(hostname());
      const paths = setupPaths(box.agentDir);
      const seed = await seedManaged(box, stub.executable, {
        plan: localPlan(choices, paths.socket),
      });
      const socket = await wirePeer(box, paths.socket);
      const survivorHost = hostFor(box, { sessionId: "survivor" });
      const survivor = await attach(survivorHost, socket, 0, seed);
      await resetLocal(box.agentDir);
      const runtimes = runtimeRecorder();
      const restart = vi.fn<Restart>();
      const host = hostFor(box, {
        setup: {
          backend: { acquire: async () => stub.executable },
          description: "Sandbox",
          restart,
          runtime: runtimes.runtime,
        },
      });
      const apply = await action(host, [...edits, "Apply: Ready", "Apply"]);
      await expect(apply.outcome()).resolves.toMatchObject({
        ok: false,
        headline: expect.stringContaining("Settings saved but not active yet") as unknown,
      });
      expect(host.notifications.items.map(({ message }) => message).join("\n")).not.toMatch(
        /Configured and connected|Peers set up — connected/u,
      );
      expect(runtimes.sessions).toStrictEqual([]);
      expect(restart).not.toHaveBeenCalled();
      expect(socket.frames).toHaveLength(1);
      const current = await recordAt(paths);
      expect(current.gatewaySha256 === seed.setup.gatewaySha256).toBe(matches);
      await expect(status(survivorHost)).resolves.toContain(`nonce=${survivor.peer.runtimeNonce}`);
      await verify({
        paths,
        host,
        runtimes,
        socket,
        current,
        survivorHost,
        survivor,
        machine: choices.machineId,
      });
    },
  );
});
