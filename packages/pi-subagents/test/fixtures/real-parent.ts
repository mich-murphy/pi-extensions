import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { vi } from "vitest";
import { CHILD_RPC, TOOL_NAMES } from "../../contract.ts";
import type { ChildBootstrap } from "../../contract.ts";
import { wireLines } from "./wire-lines.ts";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const installed = process.env.SUBAGENTS_B_PI;
const cli = path("../../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const provider = path("./real-provider.ts");
const extension = path("../../index.ts");
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      method: Schema.optionalKey(Schema.String),
      id: Schema.optionalKey(Schema.String),
      statusKey: Schema.optionalKey(Schema.String),
      statusText: Schema.optionalKey(Schema.String),
      success: Schema.optionalKey(Schema.Boolean),
      data: Schema.optionalKey(Schema.Unknown),
      message: Schema.optionalKey(
        Schema.Struct({
          role: Schema.optionalKey(Schema.String),
          toolName: Schema.optionalKey(Schema.String),
          isError: Schema.optionalKey(Schema.Boolean),
          content: Schema.Unknown,
        }),
      ),
    }),
  ),
);
const sessionFile = Schema.decodeUnknownSync(Schema.Struct({ sessionFile: Schema.String }));
const activityRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      pid: Schema.Number,
      child: Schema.Boolean,
      input: Schema.String,
      batch: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
);
const transcriptRow = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optionalKey(Schema.Unknown),
      customType: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(Schema.Unknown),
      message: Schema.optionalKey(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
    }),
  ),
);

export const action = (name: keyof typeof TOOL_NAMES, args: object) =>
  `tools.${TOOL_NAMES[name]}(${JSON.stringify(args)})`;

export function prepare(root: string, agent: string) {
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      extensions: [provider],
      defaultTools: ["+codemode"],
      retry: { enabled: false },
      compaction: { enabled: false, keepRecentTokens: 200 },
    }),
  );
  const log = join(root, "activity");
  writeFileSync(log, "");
  return {
    mark(name: string) {
      writeFileSync(join(root, name), "");
    },
    async reached(name: string) {
      await vi.waitFor(
        () => {
          if (!existsSync(join(root, name))) {
            throw new Error(`Gate not reached: ${name}`);
          }
        },
        { timeout: 12_000 },
      );
    },
    activity: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => activityRow(line)),
  };
}

type Row = Extract<ReturnType<typeof decode>, { _tag: "Some" }>["value"];

export function realParent(
  root: string,
  agent: string,
  session?: string,
  extensions: ReadonlyArray<string> = [],
  bootstrap?: ChildBootstrap,
) {
  const child = spawn(
    installed ?? process.execPath,
    [
      ...(installed === undefined ? [cli] : []),
      "--offline",
      "--mode",
      "rpc",
      "--model",
      "fixture/one",
      "--no-approve",
      "-e",
      provider,
      "-e",
      extension,
      ...(session === undefined ? [] : ["--session", session]),
      ...extensions.flatMap((file) => ["-e", file]),
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        PI_CODING_AGENT_DIR: agent,
        [CHILD_RPC.bootstrapEnv]: bootstrap === undefined ? undefined : JSON.stringify(bootstrap),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const rows: Array<Row> = [];
  let error = "";
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    },
  );
  child.stdin.on("error", () => undefined);
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    error += chunk;
  });
  void (async () => {
    for await (const line of wireLines(child.stdout)) {
      const result = decode(line);
      if (result._tag === "Some") {
        rows.push(result.value);
      }
    }
  })();
  async function until<T>(read: () => T | undefined) {
    return vi.waitFor(
      () => {
        const found = read();
        if (found === undefined) {
          throw new Error(`Expected RPC event not received. ${error}`);
        }
        return found;
      },
      { timeout: 14_000 },
    );
  }
  let sequence = 0;
  async function rpc(type: string, args = {}) {
    const id = String(++sequence);
    child.stdin.write(`${JSON.stringify({ type, id, ...args })}\n`);
    const result = await until(() => rows.find((row) => row.type === "response" && row.id === id));
    if (result.success !== true) {
      throw new Error(`${type} failed: ${JSON.stringify(result)}`);
    }
    return result.data;
  }
  const prompt = async (text: string) =>
    rpc("prompt", { message: text, streamingBehavior: "followUp" });
  return {
    child,
    rows,
    rpc,
    prompt,
    until,
    async script(code: string) {
      const start = rows.length;
      await prompt(`SCRIPT ${code}`);
      return until(
        () =>
          rows
            .slice(start)
            .find(({ type, message }) => type === "message_end" && message?.toolName === "codemode")
            ?.message,
      );
    },
    async sessionFile() {
      return sessionFile(await rpc("get_state")).sessionFile;
    },
    async quit() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
      try {
        return await exited;
      } finally {
        clearTimeout(timer);
      }
    },
    async crash() {
      child.kill("SIGKILL");
      return exited;
    },
  };
}

export function transcript(file: string) {
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  return raw.split("\n").flatMap((line) => {
    const result = transcriptRow(line);
    return result._tag === "Some" ? [result.value] : [];
  });
}

export function childFiles(file: string) {
  const dir = join(dirname(file), "subagents");
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => join(dir, name))
    : [];
}

export const inbox = (file: string) =>
  transcript(file).flatMap((row) => {
    if (row.type === "custom_message") {
      return [JSON.stringify(row.content)];
    }
    return row.type === "message" && row.message?.role === "user"
      ? [JSON.stringify(row.message.content)]
      : [];
  });
