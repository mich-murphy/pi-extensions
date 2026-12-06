import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { ZodType } from "zod";
import { isBelowMinimumClaudeCode, resolveClaudeExecutable } from "../sdk/claude-executable";
import type { OfflineInput } from "./offline-sdk-contract";
import { offlineContractPath } from "./offline-sdk-contract";

const execute = promisify(execFile);
const sandbox = "/usr/bin/sandbox-exec";

function unavailableReason(): string | undefined {
  if (process.platform !== "darwin") {
    return "the offline SDK contract requires macOS sandbox-exec";
  }

  return resolveClaudeExecutable() === undefined
    ? "the offline SDK contract requires Claude Code on PATH or PI_CLAUDE_PATH"
    : undefined;
}

export function offlineSdkSkipReason(): string | undefined {
  const reason = unavailableReason();

  if (reason !== undefined && process.env.PI_CLAUDE_OFFLINE_GATE === "1") {
    throw new Error(reason);
  }

  return reason;
}

export async function sandboxedOutput(
  command: string,
  args: ReadonlyArray<string>,
  variables: Readonly<Record<string, string | undefined>>,
  timeout: number,
): Promise<string> {
  const home = await mkdtemp(resolve(tmpdir(), "pi-sdk-contract-"));

  try {
    const profile = resolve(home, "network.sb");
    await writeFile(
      profile,
      '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
    );

    const result = await execute(sandbox, ["-f", profile, command, ...args], {
      timeout,
      maxBuffer: 65_536,
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        PI_CODING_AGENT_DIR: resolve(home, "agent"),
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        ...variables,
      },
    }).catch(() => {
      throw new Error("sandboxed SDK fixture failed to return a report");
    });

    return result.stdout;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function describeOfflineClaude() {
  const reason = unavailableReason();
  const executable = resolveClaudeExecutable();
  if (reason !== undefined || executable === undefined) {
    throw new Error(reason ?? "Claude Code is unavailable");
  }

  const path = resolve(executable);
  const output = await sandboxedOutput(path, ["--version"], {}, 10_000);
  const version = /^\d+\.\d+\.\d+/u.exec(output.trim())?.[0];
  if (version === undefined || isBelowMinimumClaudeCode(version)) {
    throw new Error("sandboxed Claude Code did not report a supported version");
  }

  return { path, version };
}

export async function runOfflineSdk<T>(
  input: OfflineInput,
  report: ZodType<T>,
  timeout = 45_000,
): Promise<T> {
  const executable = resolveClaudeExecutable();
  if (executable === undefined) {
    throw new Error("the offline fixture requires a Claude Code executable");
  }

  const output = await sandboxedOutput(
    process.execPath,
    [resolve("node_modules/jiti/lib/jiti-cli.mjs"), offlineContractPath],
    {
      PI_CLAUDE_PATH: resolve(executable),
      PI_SDK_OFFLINE_CHILD: "1",
      PI_SDK_OFFLINE_PLAN: JSON.stringify(input),
    },
    timeout,
  );

  return report.parse(JSON.parse(output));
}
