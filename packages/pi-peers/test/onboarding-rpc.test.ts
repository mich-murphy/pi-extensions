import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { addAbortSignal } from "node:stream";
import type { Readable } from "node:stream";
import type { RpcCommand, RpcExtensionUIResponse } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest.js";
import { executableDigest } from "../onboarding/backend.js";
import { digest } from "../onboarding/files.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { builtGateway } from "./onboarding-fixtures.js";

const repository = resolve(import.meta.dirname, "../../..");
const piDirectory = join(repository, "node_modules/@earendil-works/pi-coding-agent");
const pi = readManifest(join(piDirectory, "package.json"));
const fixture = join(import.meta.dirname, "fixtures/onboarding-rpc.ts");
const hasSocketFixture = process.platform !== "win32" && existsSync(builtGateway);
const limit = 8000;
const pinned = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      devDependencies: Schema.Struct({ "@earendil-works/pi-coding-agent": Schema.String }),
    }),
  ),
)(readFileSync(join(repository, "package.json"), "utf8")).devDependencies[
  "@earendil-works/pi-coding-agent"
];

const decodeFrame = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optionalKey(Schema.String),
      method: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      options: Schema.optionalKey(Schema.Array(Schema.String)),
      success: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
type Frame = ReturnType<typeof decodeFrame>;

function launch(root: string, agent: string) {
  return spawn(
    process.execPath,
    [
      join(piDirectory, pi.bin.pi),
      "--mode",
      "rpc",
      "--offline",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-mcp",
      "--no-approve",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--extension",
      fixture,
    ],
    {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        TMPDIR: root,
        PI_CODING_AGENT_DIR: agent,
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
}

async function* frames(stdout: Readable) {
  let pending = "";
  for await (const chunk of stdout.setEncoding("utf8")) {
    if (typeof chunk !== "string") {
      throw new TypeError("Expected text from Pi");
    }
    const lines = `${pending}${chunk}`.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      yield decodeFrame(line);
    }
  }
}

function rpcPeer(child: ReturnType<typeof launch>) {
  const stdout = addAbortSignal(AbortSignal.timeout(limit), child.stdout);
  const queue = frames(stdout);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (data: string) => {
    stderr += data;
  });
  const failed = (error: Error) => {
    stdout.destroy(error);
  };
  child.on("error", failed);
  child.stdin.on("error", failed);

  async function receive(match: (frame: Frame) => boolean, waitingFor: string): Promise<Frame> {
    let last: Frame | undefined;
    try {
      for (;;) {
        const next = await queue.next();
        if (next.done === true) {
          throw new Error("Pi closed stdout");
        }
        last = next.value;
        if (match(last)) {
          return last;
        }
      }
    } catch (error) {
      throw new Error(`Waiting for ${waitingFor}; last frame ${JSON.stringify(last)}. ${stderr}`, {
        cause: error,
      });
    }
  }

  return {
    send: (frame: RpcCommand | RpcExtensionUIResponse) =>
      child.stdin.write(`${JSON.stringify(frame)}\n`),
    receive,
    close: () => {
      stdout.destroy();
    },
  };
}

type Rpc = ReturnType<typeof rpcPeer>;

async function stop(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const closed = once(child, "exit", { signal: AbortSignal.timeout(2000) });
  child.kill("SIGKILL");
  await closed;
}

async function withPi(run: (rpc: Rpc, root: string, agent: string) => Promise<void>) {
  expect(pi.version).toBe(pinned);
  const root = await realpath(await mkdtemp(join(tmpdir(), "pr-")));
  try {
    const agent = join(root, "agent");
    await mkdir(agent, { mode: 0o700 });
    await writeFile(
      join(agent, "settings.json"),
      JSON.stringify({ enableInstallTelemetry: false }),
    );
    const child = launch(root, agent);
    const rpc = rpcPeer(child);
    try {
      rpc.send({ type: "get_state", id: "ready" });
      await rpc.receive((frame) => frame.id === "ready" && frame.success === true, "Pi startup");
      await run(rpc, root, agent);
    } finally {
      await stop(child);
      rpc.close();
    }
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function notification(rpc: Rpc, text: string) {
  return rpc.receive(
    (frame) => frame.method === "notify" && frame.message?.includes(text) === true,
    text,
  );
}

async function command(rpc: Rpc, message: string, output: string) {
  rpc.send({ type: "prompt", message });
  return notification(rpc, output);
}

async function recording(rpc: Rpc) {
  return command(rpc, "/setup-record", "Recorded setup actions:");
}

async function snapshot(root: string) {
  const names = await readdir(root, { recursive: true });
  return Promise.all(
    names.toSorted().map(async (name) => {
      const path = join(root, name);
      const entry = await lstat(path);
      const contents = entry.isFile() ? digest(await readFile(path)) : undefined;
      return { name, mode: entry.mode, mtime: entry.mtimeMs, contents };
    }),
  );
}

async function writeManaged(agent: string, socketPath: string) {
  const state = join(agent, "pi-peers");
  await mkdir(state, { mode: 0o700 });
  const plan = localPlan(defaultChoices("desk"), socketPath);
  const adapter = JSON.stringify(plan.adapter);
  const gateway = JSON.stringify(plan.gateway);
  const gatewayPath = join(state, "gateway.json");
  const metadata = JSON.stringify({
    version: 1,
    executable: builtGateway,
    executableSha256: await executableDigest(builtGateway),
    adapterSha256: digest(adapter),
    gatewaySha256: digest(gateway),
    gatewayPath,
    socketPath,
  });
  await Promise.all([
    writeFile(join(agent, "pi-peers.json"), adapter),
    writeFile(gatewayPath, gateway),
    writeFile(join(state, "setup.json"), metadata),
  ]);
  return gatewayPath;
}

async function withSocket(socketPath: string, run: (accepts: () => number) => Promise<void>) {
  let count = 0;
  const server = createServer((socket) => {
    count += 1;
    socket.destroy();
  });
  const listening = once(server, "listening", { signal: AbortSignal.timeout(2000) });
  server.listen(socketPath);
  try {
    await listening;
    const client = createConnection(socketPath);
    try {
      await once(client, "close", { signal: AbortSignal.timeout(2000) });
    } finally {
      client.destroy();
    }
    expect(count).toBe(1);
    await run(() => count - 1);
  } finally {
    const closed = once(server, "close", { signal: AbortSignal.timeout(2000) });
    server.close();
    await closed;
  }
}

async function review(rpc: Rpc) {
  rpc.send({ type: "prompt", message: "/peers setup" });
  const frame = await rpc.receive((value) => value.method === "select", "setup review");
  expect(frame.options).toContain("Apply: Ready");
  if (frame.id === undefined) {
    throw new Error("No setup dialog ID");
  }
  return frame.id;
}

async function cancelRoot(rpc: Rpc) {
  const frame = await rpc.receive(
    (value) => value.method === "select" || value.method === "notify",
    "root setup dialog",
  );
  expect({ title: frame.title, notice: frame.message }).toStrictEqual({
    title: "Peers",
    notice: undefined,
  });
  if (frame.id === undefined) {
    throw new Error("No root dialog ID");
  }
  rpc.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
  await notification(rpc, "Cancelled. Nothing was changed.");
}

async function refuseReviews(rpc: Rpc) {
  const old = await review(rpc);
  rpc.send({ type: "extension_ui_response", id: old, value: "Apply: Ready (not offered)" });
  await cancelRoot(rpc);
  const current = await review(rpc);
  expect(current).not.toBe(old);
  rpc.send({ type: "extension_ui_response", id: old, value: "Apply: Ready" });
  rpc.send({ type: "extension_ui_response", id: current, cancelled: true });
  await cancelRoot(rpc);
}

describe("peers setup through the pinned offline Pi CLI", () => {
  test.skipIf(!hasSocketFixture)(
    "Doctor and status inspect the saved setup without opening the gateway socket or changing files (needs the debug gateway and Unix sockets)",
    { timeout: 13_000 },
    async () => {
      await withPi(async (rpc, root, agent) => {
        const socket = join(root, "s");
        const gateway = await writeManaged(agent, socket);
        await withSocket(socket, async (accepts) => {
          const before = await snapshot(root);
          const doctor = await command(rpc, "/peers doctor", "Peers doctor (read-only)");
          expect(doctor.message).toContain("Socket entry: present");
          expect(doctor.message).toContain("Remote config snapshot: disabled");
          const status = await command(rpc, "/peers status", "None (this machine only)");
          expect(status.message).toContain("Remote link");
          const calls = {
            calls: [],
            processes: Array.from({ length: 2 }, () => [builtGateway, "--diagnose", gateway]),
          };
          const actual = await recording(rpc);
          expect(actual.message).toBe(`Recorded setup actions: ${JSON.stringify(calls)}`);
          expect(accepts()).toBe(0);
          await expect(snapshot(root)).resolves.toStrictEqual(before);
        });
      });
    },
  );

  test(
    "wrong, stale and cancelled setup replies cannot authorize Apply",
    { timeout: 13_000 },
    async () => {
      await withPi(async (rpc, root) => {
        const before = await snapshot(root);
        await refuseReviews(rpc);
        await expect(snapshot(root)).resolves.toStrictEqual(before);
        const refused = await recording(rpc);
        expect(refused.message).toBe('Recorded setup actions: {"calls":[],"processes":[]}');
        const id = await review(rpc);
        rpc.send({ type: "extension_ui_response", id, value: "Apply: Ready" });
        const result = await rpc.receive((frame) => frame.method === "notify", "setup result");
        expect(result.message).toContain("Setup failed");
        const approved = await recording(rpc);
        expect(approved.message).toBe(
          'Recorded setup actions: {"calls":["acquisition"],"processes":[]}',
        );
      });
    },
  );
});
