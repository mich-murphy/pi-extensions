import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { sandbox, seedManaged, wirePeer } from "./support.js";
import { bounded, gatewayBinary, trackChildren } from "./support.native.js";

async function inventory(root: string, ignored: ReadonlyArray<string>) {
  const entries = ["", ...(await readdir(root, { recursive: true }))]
    .toSorted()
    .filter((entry) => !ignored.includes(entry));
  return Promise.all(
    entries.map(async (entry) => {
      const path = join(root, entry);
      const { mode, mtimeNs, size } = await lstat(path, { bigint: true });
      return {
        entry,
        mode,
        mtimeNs,
        size,
        bytes: (mode & 0o17_0000n) === 0o10_0000n ? await readFile(path) : undefined,
      };
    }),
  );
}

const decodeEvent = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      method: Schema.optionalKey(Schema.String),
      id: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      options: Schema.optionalKey(Schema.Array(Schema.String)),
      message: Schema.optionalKey(Schema.String),
      success: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);
const decodeHelper = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      args: Schema.Array(Schema.String),
      pid: Schema.Int,
    }),
  ),
);
type RpcEvent = ReturnType<typeof decodeEvent>;

async function* jsonLines(stream: Readable) {
  let incomplete = "";
  for await (const chunk of stream.setEncoding("utf8")) {
    assert(typeof chunk === "string");
    const lines = (incomplete + chunk).split("\n");
    incomplete = lines.pop() ?? "";
    yield* lines;
  }
}

function rpcClient(pi: ChildProcess) {
  assert(pi.stdout !== null && pi.stdin !== null && pi.stderr !== null);
  let stderr = "";
  pi.stderr.setEncoding("utf8").on("data", (data: string) => {
    stderr += data;
  });
  const rpc = jsonLines(pi.stdout);
  type Request =
    | { id?: string; type: "extension_ui_response"; cancelled?: true; value?: string }
    | { id: string; type: "prompt"; message: string };
  const send = (value: Request) => {
    pi.stdin?.write(`${JSON.stringify(value)}\n`);
  };
  const read = async (matches: (event: RpcEvent) => boolean): Promise<RpcEvent> => {
    const line = await rpc.next();
    if (line.done === true) {
      throw new Error(`Pi closed its RPC output: ${stderr}`);
    }
    const event = decodeEvent(line.value);
    if (event.type === "extension_error") {
      throw new Error(line.value);
    }
    return matches(event) ? event : read(matches);
  };
  const next = async (matches: (event: RpcEvent) => boolean, label: string) =>
    bounded(read(matches), label);
  const dialog = async (title: string) => {
    const event = await next(({ method }) => method === "select", `${title} dialog`);
    expect(event.title?.split("\n")[0]).toBe(title);
    assert(event.id !== undefined);
    return event;
  };
  const answer = (event: RpcEvent, value?: string) => {
    assert(event.id !== undefined);
    send({
      type: "extension_ui_response",
      id: event.id,
      ...(value === undefined ? { cancelled: true } : { value }),
    });
  };
  const command = (id: string, action: string) => {
    send({ id, type: "prompt", message: `/peers ${action}` });
  };
  const settled = async (id: string) => {
    const response = await next((event) => event.type === "response" && event.id === id, id);
    expect(response.success).toBe(true);
  };
  return { next, dialog, answer, command, settled };
}

function readOnlyHelper({ args }: ReturnType<typeof decodeHelper>) {
  return (
    args[0] === gatewayBinary &&
    (args[1] === "--diagnose" || (args[1] === "--version" && args[2] === "--json"))
  );
}

describe("Pinned Pi RPC", () => {
  test(
    "Pi RPC requires the exact current Setup reply and runs only read-only diagnosis for Doctor and Status",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const children = trackChildren(box);
      const fixture = join(box.root, "fixture.ts");
      const calls = join(box.root, "calls");
      const effects = join(box.root, "effects");
      await writeFile(calls, "");
      await writeFile(effects, "");
      const entry = fileURLToPath(new URL("../../index.ts", import.meta.url));
      const model = fileURLToPath(
        new URL("../../../../test-support/scripted-model.ts", import.meta.url),
      );
      await writeFile(
        fixture,
        `
import { appendFileSync } from "node:fs";
import { ChildProcess } from "node:child_process";
import register from ${JSON.stringify(entry)};
import { registerScriptedProvider } from ${JSON.stringify(model)};
export default function(pi) {
  registerScriptedProvider(pi, { provider: "native-test", api: "native-test", scriptEnv: "UNEXPECTED_MODEL_CALL", snapshotEnv: "UNEXPECTED_MODEL_CALL" });
  const spawn = ChildProcess.prototype.spawn;
  const active = new Map();
  ChildProcess.prototype.spawn = function(options) {
    const result = spawn.call(this, options);
    active.set(this, new Promise((resolve) => this.once("close", () => {
      active.delete(this);
      resolve();
    })));
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: options.args, pid: this.pid }) + "\\n");
    return result;
  };
  pi.on("session_shutdown", async () => {
    ChildProcess.prototype.spawn = spawn;
    await Promise.all([...active].map(([child, done]) => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return done;
    }));
  });
  const unexpected = (effect) => {
    appendFileSync(${JSON.stringify(effects)}, effect + "\\n");
    throw new Error("off-line " + effect);
  };
  register(pi, {
    description: "Offline refusal fixture",
    backend: { acquire: async () => unexpected("acquire") },
    runtime: async () => unexpected("runtime"),
    restart: async () => unexpected("restart"),
  });
}
`,
      );
      const cli = fileURLToPath(new URL("../../../../node_modules/.bin/pi", import.meta.url));
      const pi = children.spawn(
        process.execPath,
        [
          cli,
          "--mode",
          "rpc",
          "--offline",
          "--no-session",
          "--no-extensions",
          "--no-skills",
          "--no-prompt-templates",
          "--no-themes",
          "--provider",
          "native-test",
          "--model",
          "scripted",
          "-e",
          fixture,
        ],
        {
          cwd: box.root,
          env: {
            HOME: box.home,
            PI_CODING_AGENT_DIR: box.agentDir,
            PATH: "/usr/bin:/bin",
            LANG: "C",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const started = children.starts[0];
      assert(started);
      box.cleanup(async () => {
        pi.stdin?.end();
        await bounded(started.exited, "Pi cleanup");
      });
      const { next, dialog, answer, command, settled } = rpcClient(pi);

      command("first", "setup");
      const first = await dialog("Peers › Setup");
      expect(first.options).toContain("Apply: Ready");
      const before = await inventory(box.root, ["calls", "effects"]);
      answer(first, "Apply: Ready (not offered)");
      answer(await dialog("Peers"));
      await settled("first");
      await expect(inventory(box.root, ["calls", "effects"])).resolves.toStrictEqual(before);
      await expect(readFile(effects, "utf8")).resolves.toBe("");
      await expect(readFile(calls, "utf8")).resolves.toBe("");

      command("second", "setup");
      const second = await dialog("Peers › Setup");
      expect(second.id).not.toBe(first.id);
      expect(second.options).toContain("Apply: Ready");
      answer(first, "Apply: Ready");
      answer(second);
      answer(await dialog("Peers"));
      await settled("second");
      await expect(inventory(box.root, ["calls", "effects"])).resolves.toStrictEqual(before);
      await expect(readFile(effects, "utf8")).resolves.toBe("");
      await expect(readFile(calls, "utf8")).resolves.toBe("");

      command("valid", "setup");
      const valid = await dialog("Peers › Setup");
      expect(valid.id).not.toBe(second.id);
      answer(valid, "Apply: Ready");
      const failure = await next(({ method }) => method === "notify", "acquisition refusal");
      expect(failure.message).toContain("Setup failed");
      await settled("valid");
      await expect(readFile(effects, "utf8")).resolves.toBe("acquire\n");
      await expect(readFile(calls, "utf8")).resolves.toBe("");

      const { config, paths } = await seedManaged(box, gatewayBinary);
      const trap = await wirePeer(box, config.socketPath);
      const configured = await inventory(box.root, ["calls", "effects"]);
      command("doctor", "doctor");
      const doctor = await next(({ method }) => method === "notify", "Doctor report");
      expect(doctor.message).toContain("Peers doctor (read-only)");
      expect(doctor.message).toContain("Socket entry: present");
      expect(doctor.message).toContain("Remote config snapshot: disabled");
      await settled("doctor");
      command("status", "status");
      const status = await next(({ method }) => method === "notify", "Status report");
      expect(status.message).toContain("Remote link");
      expect(status.message).toContain("None (this machine only)");
      await settled("status");
      const recorded = await readFile(calls, "utf8");
      const helpers = recorded
        .trim()
        .split("\n")
        .map((line) => decodeHelper(line));
      expect(helpers.every((helper) => readOnlyHelper(helper))).toBe(true);
      const diagnoses = helpers.filter(({ args }) => args[1] === "--diagnose");
      expect(diagnoses.map(({ args }) => args)).toStrictEqual(
        Array.from({ length: 2 }, () => [gatewayBinary, "--diagnose", paths.gateway]),
      );
      for (const { pid } of helpers) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      }
      expect(trap.connections).toStrictEqual([]);
      await expect(inventory(box.root, ["calls", "effects"])).resolves.toStrictEqual(configured);
      await expect(readFile(effects, "utf8")).resolves.toBe("acquire\n");
      pi.stdin?.end();
      await expect(bounded(started.exited, "Pi RPC EOF exit")).resolves.toStrictEqual({
        code: 0,
        signal: null,
      });
    },
  );
});
