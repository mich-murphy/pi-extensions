import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertyTimeout } from "../../../test-support/hegel-settings.js";
import type { createAdapterRuntime } from "../adapter/runtime.js";
import { AdapterSession } from "../adapter/session.js";
import { freshId } from "../adapter/transport.js";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { saveOwnedPlan } from "../onboarding/update.js";
import type { Frame } from "../protocol/schema.js";
import { decodeFrame, encodeFrame, frameBodyLength } from "../protocol/wire.js";
import { wireDelivery } from "./inbox-session-fixture.js";
import { nativePropertySettings } from "./native-property-settings.js";
import { connected, extensionHost, identity } from "./onboarding-extension-fixture.js";
import { nativeFixture, nativeUntil } from "./onboarding-fixtures.js";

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

type Registration = Extract<Frame, { op: "register" }>;

function acceptRegistration(socket: Socket, frame: Registration, machineId: string): void {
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
}

function admissionFixture(
  machineId: string,
  afterInitial: (socket: Socket, frame: Registration) => void,
) {
  const sockets = new Set<Socket>();
  const witnessed = Promise.withResolvers<{ socket: Socket; frame: Registration }>();
  const later: Array<Registration> = [];
  let first = true;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    admissionInput(socket, (frame) => {
      if (frame.op !== "register") {
        return;
      }
      if (!first) {
        later.push(frame);
        afterInitial(socket, frame);

        return;
      }

      first = false;
      acceptRegistration(socket, frame, machineId);
      witnessed.resolve({ socket, frame });
    });
  });
  return { server, sockets, witnessed: witnessed.promise, later };
}

async function closeAdmission(gateway: ReturnType<typeof admissionFixture>): Promise<void> {
  for (const socket of gateway.sockets) {
    socket.destroy();
  }
  await new Promise<void>((resolve) => {
    gateway.server.close(() => {
      resolve();
    });
  });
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
  start,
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
  if (start !== false) {
    void session.start();
  }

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
  const gateway = admissionFixture(machineId, (socket, { rid }) => {
    failedRegistration(socket, rid, failure);
  });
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
    const nonces = gateway.later.map(({ runtimeNonce }) => runtimeNonce);
    expect(nonces).not.toHaveLength(0);
    expect(nonces).not.toContain(previous.runtimeNonce);
    const status = await host.command("status");
    expect(identity(status)).toStrictEqual(previous);
    expect(status.join("\n")).toContain("Inbox: 1 messages");
    hit(failure);
  } finally {
    await host.event("session_shutdown");
    await closeAdmission(gateway);
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

describe("guarded admission failure", () => {
  test(
    "Activate preserves the old identity and inbox on a closed or full registration",
    { timeout: propertyTimeout(60_000, 50) },
    async () => {
      await reachRun(nativePropertySettings(8), admissionFailures, failedAdmissionKeepsInbox);
    },
  );
});

const admissionModes = ["reuse", "replace"] as const;
type AdmissionMode = (typeof admissionModes)[number];

function racingRuntime(
  takeRace: () => (() => Promise<void>) | undefined,
): typeof createAdapterRuntime {
  return async (config, peer, pi, context, ensure, start) =>
    quickAdmissionRuntime(
      config,
      peer,
      pi,
      context,
      ensure === undefined
        ? undefined
        : async (...args) => {
            await takeRace()?.();
            return ensure(...args);
          },
      start,
    );
}

function refuseNewGeneration(
  socket: Socket,
  frame: Registration,
  live: string,
  machineId: string,
): void {
  if (frame.expectedConfigSha256 === live) {
    acceptRegistration(socket, frame, machineId);
  } else {
    socket.write(
      encodeFrame(
        {
          v: 2,
          op: "result",
          rid: frame.rid,
          forOp: "register",
          outcome: { tag: "error", code: "config_mismatch" },
        },
        "adapter-delivery",
      ),
    );
  }
}

async function admissionUsesReviewedHash(tc: TestCase, hit: (mode: AdmissionMode) => void) {
  const mode = tc.draw(sampledFrom(admissionModes));
  const suffix = tc.draw(fromRegex("[a-z][a-z0-9]{0,7}"));
  const fixture = await nativeFixture();
  const agent = join(fixture.root, "agent");
  const paths = setupPathsForFixture(fixture.root, agent);
  const current = localPlan({ ...defaultChoices("local"), machineId: "local" }, paths.socket);
  const backend = { acquire: async () => fixture.executable };
  let race: (() => Promise<void>) | undefined;
  let live = "";
  const gateway = admissionFixture("local", (socket, frame) => {
    refuseNewGeneration(socket, frame, live, "local");
  });
  const host = extensionHost({
    backend,
    description: "Concurrent reviewed admission",
    runtime: racingRuntime(() => {
      const next = race;
      race = undefined;
      return next;
    }),
  });
  try {
    const record = await applyLocal(agent, current, backend, () => undefined);
    await new Promise<void>((resolve) => {
      gateway.server.listen(paths.socket, resolve);
    });
    await host.event("session_start");
    const peer = await seedUnread(host, gateway, 31);
    const reviewed = localPlan(
      {
        ...current.choices,
        label: mode === "replace" ? `Reviewed ${suffix}` : current.choices.label,
      },
      paths.socket,
    );
    const reviewedRecord = await saveOwnedPlan(agent, record, reviewed, true);
    race = async () => {
      const gatewayOnly = {
        ...reviewed,
        gateway: { ...reviewed.gateway, scopeIds: [...reviewed.gateway.scopeIds, `new-${suffix}`] },
      };
      const newer = await saveOwnedPlan(agent, reviewedRecord, gatewayOnly, true);
      live = newer.gatewaySha256;
    };
    const outcome = await host.command("setup", ["Activate saved configuration", "APPLY"]);
    expect(live).not.toBe(reviewedRecord.gatewaySha256);
    expect(gateway.later.map(({ expectedConfigSha256 }) => expectedConfigSha256)).toStrictEqual([
      reviewedRecord.gatewaySha256,
    ]);
    expect(outcome.join(" ").toLowerCase()).toContain("the saved settings changed");
    const status = await host.command("status");
    expect(identity(status)).toStrictEqual(peer);
    expect(status.join(" ")).toContain("Inbox: 1 messages");
    hit(mode);
  } finally {
    await host.event("session_shutdown");
    await closeAdmission(gateway);
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  }
}

function setupPathsForFixture(root: string, agent: string) {
  vi.stubEnv("HOME", root);
  vi.stubEnv("PI_CODING_AGENT_DIR", agent);
  return setupPaths(agent);
}

describe("reviewed registration generation", () => {
  test(
    "a concurrent commit cannot substitute the reviewed hash on the wire",
    { timeout: propertyTimeout(30_000, 6) },
    async () => {
      await reachRun(nativePropertySettings(6), admissionModes, admissionUsesReviewedHash);
    },
  );
});
