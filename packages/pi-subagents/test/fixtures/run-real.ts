import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { expect } from "vitest";
import { CHILD_REQUEST, RUN_RECORD } from "../../contract.ts";

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const executable = process.env.SUBAGENTS_B_PI ?? process.execPath;
const cliArgs =
  process.env.SUBAGENTS_B_PI === undefined
    ? [
        fileURLToPath(
          new URL(
            "../../../../node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
            import.meta.url,
          ),
        ),
      ]
    : [];
const notice = Schema.Struct({
  type: Schema.Literal("extension_ui_request"),
  method: Schema.Literal("notify"),
  message: Schema.String,
});

const resultSchema = Schema.Struct({
  reason: Schema.optionalKey(Schema.String),
  ended: Schema.Boolean,
  taken: Schema.Array(Schema.String),
  outcomes: Schema.Array(RUN_RECORD.members[1].fields.outcome),
  requests: Schema.Array(CHILD_REQUEST),
  reported: Schema.Array(Schema.String),
  errors: Schema.Array(Schema.String),
});
const resultOrError = Schema.Union([resultSchema, Schema.Struct({ error: Schema.String })]);
const decodeResult = Schema.decodeUnknownSync(Schema.fromJsonString(resultOrError));

export async function runReal(
  options: object,
  fixture: {
    transform?: boolean;
    retryDelayMinutes?: number;
    failStart?: boolean;
    retryOrder?: "before" | "after";
  } = {},
): Promise<typeof resultSchema.Type & { log: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-subagents-b-real-"));
  const agent = join(root, "agent");
  const logFile = join(root, "activity");
  const extensions = join(agent, "extensions");
  await mkdir(extensions, { recursive: true });
  await writeFile(logFile, "");
  await writeFile(
    join(extensions, "provider.ts"),
    `export { default } from ${JSON.stringify(path("./scripted-provider.ts"))};\n`,
  );
  if (fixture.retryDelayMinutes !== undefined) {
    if (fixture.retryOrder === undefined) {
      await writeFile(
        join(extensions, "retry.ts"),
        `export { default } from ${JSON.stringify(path("../../../pi-retry/index.ts"))};\n`,
      );
    }
    await writeFile(
      join(agent, "settings.json"),
      JSON.stringify({
        retry: { enabled: false },
        piRetry: { transient: { delaysMinutes: [fixture.retryDelayMinutes], maxAttempts: 1 } },
      }),
    );
  }
  await writeFile(
    join(agent, "mcp.json"),
    JSON.stringify({
      mcpServers: Object.fromEntries(
        ["desk", "other"].map((name) => [
          name,
          {
            command: process.execPath,
            args: [path("./local-mcp.ts"), name, logFile],
            exposure: "codemode",
          },
        ]),
      ),
    }),
  );
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_"))),
    PI_CODING_AGENT_DIR: agent,
    SUBAGENTS_B_LOG: logFile,
    SUBAGENTS_B_RETRY_ORDER: fixture.retryOrder,
    SUBAGENTS_B_FAIL_START: fixture.failStart === true ? "1" : undefined,
    SUBAGENTS_B_TRANSFORM: fixture.transform === true ? "1" : undefined,
  };
  const parent = spawn(
    executable,
    [
      ...cliArgs,
      "--offline",
      "--mode",
      "rpc",
      "--model",
      "fixture/one",
      "--no-session",
      "--no-approve",
      "-e",
      path("./run-parent.ts"),
    ],
    {
      env,
      cwd: root,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const output: Array<string> = [];
  const errors: Array<string> = [];
  const timeout = setTimeout(() => parent.kill("SIGTERM"), 14_000);
  const force = setTimeout(() => parent.kill("SIGKILL"), 16_000);
  parent.stdout.setEncoding("utf8").on("data", (chunk: string) => output.push(chunk));
  parent.stderr.setEncoding("utf8").on("data", (chunk: string) => errors.push(chunk));
  parent.stdin.on("error", () => undefined);
  parent.stdin.write(
    `${JSON.stringify({ type: "prompt", message: `/exercise ${JSON.stringify(options)}` })}\n`,
  );
  try {
    const { code, signal } = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      parent.once("close", (exitCode, exitSignal) => {
        resolve({ code: exitCode, signal: exitSignal });
      });
      parent.once("error", reject);
    });
    const messages = output
      .join("")
      .split("\n")
      .flatMap((line) => {
        const record = Schema.decodeUnknownOption(Schema.fromJsonString(notice))(line);
        return record._tag === "Some" ? [decodeResult(record.value.message)] : [];
      });
    const [message] = messages;
    if (code !== 0 || signal !== null || message === undefined || "error" in message) {
      throw new Error(output.join("") + errors.join(""));
    }
    const log = await readFile(logFile, "utf8");
    const pids = [
      parent.pid,
      ...Array.from(log.matchAll(/^(?:provider|mcp):(?<pid>\d+)$/gmu), (match) =>
        Number(match.groups?.pid),
      ),
    ];
    for (const pid of new Set(pids)) {
      expect(() => process.kill(pid ?? Number.NaN, 0)).toThrow(/ESRCH/u);
    }
    return { ...message, log };
  } finally {
    clearTimeout(timeout);
    clearTimeout(force);
    parent.stdin.end();
    await rm(root, { force: true, recursive: true });
  }
}
