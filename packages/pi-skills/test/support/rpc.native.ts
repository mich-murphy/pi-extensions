import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { fileURLToPath } from "node:url";
import type { RpcCommand } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import {
  attachJsonlLineReader,
  serializeJsonLine,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc/jsonl.js";
import { writeFile } from "./files.ts";
import type { Workspace } from "./files.ts";
import { rpcProvider } from "./rpc-provider.ts";
import { scriptedModelId, scriptedProviderId } from "./scripted-provider.ts";
import type { ScriptedStep } from "./scripted-provider.ts";

const cli = fileURLToPath(
  new URL("../../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url),
);
const extension = fileURLToPath(new URL("../../index.ts", import.meta.url));
const providerModule = fileURLToPath(new URL("./rpc-provider.ts", import.meta.url));
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ type: Schema.String }), [
      Schema.Record(Schema.String, Schema.Unknown),
    ]),
  ),
);
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.Struct({ provider: Schema.String, id: Schema.String, name: Schema.String }),
      messages: Schema.Array(
        Schema.StructWithRest(Schema.Struct({ role: Schema.String }), [
          Schema.Record(Schema.String, Schema.Unknown),
        ]),
      ),
      tools: Schema.Array(Schema.String),
    }),
  ),
);

export type WireRow = ReturnType<typeof decodeRecord>;
export type WireRequest = ReturnType<typeof decodeRequest>;
export type RpcOptions = {
  cwd?: string;
  sessionFile?: string;
  codemode?: "on" | "only";
  script?: ReadonlyArray<ScriptedStep>;
  timeout?: number;
};
export type ScriptedRpc = AsyncDisposable & {
  readonly pid: number;
  readonly events: ReadonlyArray<WireRow>;
  readonly requestLog: string;
  readonly stderr: string;
  requests: () => Array<WireRequest>;
  request: (command: RpcCommand) => Promise<WireRow>;
  prompt: (message: string) => Promise<ReadonlyArray<WireRow>>;
};

type Exit = { code: number | null; signal: NodeJS.Signals | null };

export async function scriptedRpc(
  fixture: Workspace,
  options: RpcOptions = {},
): Promise<ScriptedRpc> {
  const { root, home, agentDir } = fixture;
  const script = writeFile(join(root, "rpc-script.json"), JSON.stringify(options.script ?? []));
  const provider = writeFile(
    join(root, "rpc-provider.ts"),
    `export { ${rpcProvider.name} as default } from ${JSON.stringify(providerModule)};\n`,
  );
  const requestLog = writeFile(join(root, "rpc-requests.jsonl"), "");
  const settingsPath = join(agentDir, "settings.json");
  const settings = readSettings(settingsPath);
  writeFile(
    settingsPath,
    JSON.stringify({
      ...settings,
      cacheWarming: "off",
      retry: { enabled: false },
      codemode: { mode: options.codemode ?? "on" },
    }),
  );
  const child = spawn(
    execPath,
    [
      cli,
      "--mode",
      "rpc",
      "--offline",
      "--approve",
      "--no-extensions",
      "--no-mcp",
      "--no-themes",
      "--no-prompt-templates",
      "-e",
      "builtin:codemode",
      "-e",
      extension,
      "-e",
      provider,
      "--provider",
      scriptedProviderId,
      "--model",
      scriptedModelId,
      "--tools",
      "+codemode",
      ...(options.sessionFile === undefined
        ? ["--no-session"]
        : ["--session", options.sessionFile]),
    ],
    {
      cwd: options.cwd ?? fixture.cwd,
      env: {
        PATH: env.PATH,
        TMPDIR: root,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        PI_CODING_AGENT_DIR: agentDir,
        PI_SKILLS_TEST_SCRIPT: script,
        PI_SKILLS_TEST_REQUESTS: requestLog,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const timeout = options.timeout ?? 5000;
  const rows: Array<WireRow> = [];
  const listeners = new Set<(row: WireRow) => void>();
  const ended = Promise.withResolvers<Exit>();
  const lifetime = new AbortController();
  let stderr = "";
  const fail = (cause: unknown) => {
    lifetime.abort(new Error(`Pi RPC failed. stderr: ${stderr}`, { cause }));
  };
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const detach = attachJsonlLineReader(child.stdout, (line) => {
    try {
      const row = decodeRecord(line);
      rows.push(row);
      for (const listener of listeners) {
        listener(row);
      }
    } catch (error) {
      fail(error);
    }
  });
  child.once("close", (code, signal) => {
    ended.resolve({ code, signal });
    fail({ code, signal });
  });
  let nextId = 0;
  const wait = async (
    after: number,
    match: (row: WireRow) => boolean,
    label: string,
  ): Promise<WireRow> => {
    const previous = rows.slice(after).find((row) => match(row));
    if (previous) {
      return previous;
    }
    const cancel = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]);
    cancel.throwIfAborted();
    const result = Promise.withResolvers<WireRow>();
    const onRow = (row: WireRow) => {
      if (match(row)) {
        result.resolve(row);
      }
    };
    const onAbort = () => {
      result.reject(
        new Error(`Pi RPC did not finish ${label}. stderr: ${stderr}`, { cause: cancel.reason }),
      );
    };
    listeners.add(onRow);
    cancel.addEventListener("abort", onAbort, { once: true });
    try {
      return await result.promise;
    } finally {
      listeners.delete(onRow);
      cancel.removeEventListener("abort", onAbort);
    }
  };
  const request = async (command: RpcCommand) => {
    lifetime.signal.throwIfAborted();
    const id = `test-${nextId++}`;
    const response = wait(
      rows.length,
      (row) => row.type === "response" && row.id === id,
      command.type,
    );
    child.stdin.write(serializeJsonLine({ ...command, id }));
    const row = await response;
    if (row.success !== true) {
      throw new Error(`Pi RPC ${command.type}: ${JSON.stringify(row)}\n${stderr}`);
    }
    return row;
  };
  const dispose = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
    }
    const deadline = AbortSignal.timeout(1000);
    const force = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    };
    deadline.addEventListener("abort", force, { once: true });
    try {
      await ended.promise;
    } finally {
      deadline.removeEventListener("abort", force);
      detach();
    }
  };
  try {
    await request({ type: "get_state" });
    if (child.pid === undefined) {
      throw new Error("Pi did not start a process");
    }
    return {
      pid: child.pid,
      get events() {
        return rows.filter(({ type }) => type !== "response");
      },
      get stderr() {
        return stderr;
      },
      requestLog,
      requests: () =>
        readFileSync(requestLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => decodeRequest(line)),
      request,
      prompt: async (message) => {
        const start = rows.length;
        const ack = await request({ type: "prompt", message });
        const data = ack.data;
        if (
          typeof data !== "object" ||
          data === null ||
          !("disposition" in data) ||
          data.disposition !== "started"
        ) {
          throw new Error(`Pi did not start a run: ${JSON.stringify(ack)}`);
        }
        const settled = await wait(
          start,
          ({ type }) => type === "agent_settled",
          "prompt settlement",
        );
        return rows
          .slice(start, rows.indexOf(settled) + 1)
          .filter(({ type }) => type !== "response");
      },
      [Symbol.asyncDispose]: dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

function readSettings(path: string) {
  try {
    return Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
    )(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}
