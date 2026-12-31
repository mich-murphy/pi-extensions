import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SDKControlResponse } from "@anthropic-ai/claude-agent-sdk";
import { withSandbox } from "../network-jail";
import type { Workspace } from "./workspace";

export type OfflineProcessOptions = {
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly timeout?: number;
};

async function bounded<T>(promise: Promise<T>, timeout: number, label: string): Promise<T> {
  const deadline = AbortSignal.timeout(timeout);
  const expired = Promise.withResolvers<never>();
  const fail = () => {
    expired.reject(new Error(label));
  };
  deadline.addEventListener("abort", fail, { once: true });
  try {
    return await Promise.race([promise, expired.promise]);
  } finally {
    deadline.removeEventListener("abort", fail);
  }
}

function stopGroup(pid: number | undefined) {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

export async function runOffline(
  workspace: Workspace,
  executable: string,
  args: ReadonlyArray<string>,
  { env, timeout = 10_000 }: OfflineProcessOptions = {},
) {
  return withSandbox(
    executable,
    args,
    {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      PI_CLAUDE_PATH: join(workspace.root, "no-claude"),
      JITI_FS_CACHE: "0",
      NODE_DISABLE_COMPILE_CACHE: "1",
      ...env,
      HOME: workspace.home,
      USERPROFILE: workspace.home,
      TMPDIR: workspace.root,
      TEMP: workspace.root,
      TMP: workspace.root,
      CLAUDE_CONFIG_DIR: join(workspace.home, ".claude"),
      CLAUDE_CODE_TMPDIR: workspace.root,
      PI_CODING_AGENT_DIR: workspace.agentDir,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    },
    async ({ file, args: jailed, env: isolated }) => {
      const child = spawn(file, jailed, {
        cwd: workspace.cwd,
        env: isolated,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const closed = Promise.withResolvers<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>();
      const failed = Promise.withResolvers<never>();
      child.once("close", (code, signal) => {
        closed.resolve({ code, signal });
      });
      child.once("error", () => {
        failed.reject(new Error("offline fixture failed to spawn"));
      });
      let stdout = "";
      let stderr = "";
      const checkSize = () => {
        if (stdout.length + stderr.length > 1_000_000) {
          failed.reject(new Error("offline fixture exceeded the output limit"));
        }
      };
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
        checkSize();
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
        checkSize();
      });
      try {
        const status = await bounded(
          Promise.race([closed.promise, failed.promise]),
          timeout,
          "offline fixture did not exit before its deadline",
        );
        return { ...status, stdout, stderr };
      } finally {
        stopGroup(child.pid);
        await bounded(
          closed.promise,
          timeout,
          "offline fixture did not close after group shutdown",
        );
      }
    },
  );
}

export async function runPi(
  workspace: Workspace,
  args: ReadonlyArray<string>,
  options?: OfflineProcessOptions,
) {
  const pi = fileURLToPath(new URL("../../../../node_modules/.bin/pi", import.meta.url));
  return runOffline(workspace, process.execPath, [pi, "--no-extensions", ...args], options);
}

export type ClaudeStubOptions = {
  readonly version: string;
  readonly usage?: Extract<SDKControlResponse["response"], { subtype: "success" }>["response"];
  readonly generation?: ReadonlyArray<unknown>;
  readonly envKeys?: ReadonlyArray<string>;
};

export async function writeClaudeStub(
  { root }: Workspace,
  { version, usage, generation, envKeys = [] }: ClaudeStubOptions,
) {
  const executable = join(root, "claude-fixture");
  const log = join(root, "claude-fixture.jsonl");
  const settings = JSON.stringify({ log, version, usage, generation, envKeys });
  await writeFile(
    executable,
    `#!${process.execPath}
(async () => {
  const { appendFileSync } = require("node:fs");
  const { createInterface } = require("node:readline");
  const { log, version, usage, generation, envKeys } = ${settings};
  const record = (row) => appendFileSync(log, JSON.stringify(row) + "\\n", { mode: 0o600 });
  const send = (row) => process.stdout.write(JSON.stringify(row) + "\\n");
  const argv = process.argv.slice(2);
  record({ argv, env: Object.fromEntries(envKeys.map((key) => [key, process.env[key] ?? null])) });
  if (argv.length === 1 && argv[0] === "--version") {
    process.stdout.write(version + "\\n");
    return;
  }
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const row = JSON.parse(line);
    record(row);
    if (row.type === "control_request" && (row.request.subtype === "initialize" || (row.request.subtype === "get_usage" && usage !== undefined))) {
      const response = row.request.subtype === "initialize" ? { hook_on_failure_supported: true, hooks_applied: true } : usage;
      send({ type: "control_response", response: { subtype: "success", request_id: row.request_id, response } });
    } else if (row.type === "user" && generation !== undefined) {
      for (const frame of generation) send(frame);
    } else {
      throw new Error("unexpected Claude fixture input");
    }
  }
})().catch(() => { process.exitCode = 2; process.stdin.destroy(); });
`,
    { mode: 0o700 },
  );
  return { executable, log };
}
