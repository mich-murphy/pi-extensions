import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { ZodType } from "zod";
import { isBelowMinimumClaudeCode, resolveClaudeExecutable } from "../sdk/claude-executable";
import type { OfflineInput } from "./offline-sdk-contract";
import { offlineContractPath } from "./offline-sdk-contract";

const execute = promisify(execFile);
const macSandbox = "/usr/bin/sandbox-exec";
const linuxJail = [
  "bwrap",
  "--unshare-net",
  "--bind",
  "/",
  "/",
  "--dev-bind",
  "/dev",
  "/dev",
  "--proc",
  "/proc",
];

function networkJail(profile: string): ReadonlyArray<string> | undefined {
  if (process.platform === "darwin") {
    return [macSandbox, "-f", profile];
  }

  if (process.platform === "linux") {
    const [command = "", ...args] = linuxJail;

    return spawnSync(command, [...args, "true"]).status === 0 ? linuxJail : undefined;
  }

  return undefined;
}

export function isNetworkJailAvailable(): boolean {
  return networkJail("") !== undefined;
}

function unavailableReason(): string | undefined {
  if (!isNetworkJailAvailable()) {
    return "the offline SDK contract needs macOS sandbox-exec or Linux bwrap with --unshare-net";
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

type SandboxedCommand = {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

async function withSandbox<T>(
  command: string,
  args: ReadonlyArray<string>,
  variables: Readonly<Record<string, string | undefined>>,
  run: (sandboxed: SandboxedCommand) => Promise<T>,
): Promise<T> {
  const home = await mkdtemp(resolve(tmpdir(), "pi-sdk-contract-"));

  try {
    const profile = resolve(home, "network.sb");
    await writeFile(
      profile,
      '(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*"))',
    );

    const [file = "", ...jailArgs] = networkJail(profile) ?? [];

    return await run({
      file,
      args: [...jailArgs, command, ...args],
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: process.env.TMPDIR,
        CLAUDE_CODE_TMPDIR: home,
        PI_CODING_AGENT_DIR: resolve(home, "agent"),
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        ...variables,
      },
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

export async function sandboxedOutput(
  command: string,
  args: ReadonlyArray<string>,
  variables: Readonly<Record<string, string | undefined>>,
  timeout: number,
): Promise<string> {
  return withSandbox(command, args, variables, async ({ file, args: jailed, cwd, env }) => {
    const result = await execute(file, jailed, { timeout, maxBuffer: 65_536, cwd, env }).catch(
      () => {
        throw new Error("sandboxed SDK fixture failed to return a report");
      },
    );

    return result.stdout;
  });
}

function killGroup(leader: number | undefined): void {
  try {
    if (leader !== undefined) {
      process.kill(-leader, "SIGKILL");
    }
  } catch {
    return undefined;
  }

  return undefined;
}

async function firstLineThenKill(
  { file, args, cwd, env }: SandboxedCommand,
  timeout: number,
): Promise<string> {
  const child = spawn(file, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.once("error", () => undefined);
  const timer = setTimeout(killGroup, timeout, child.pid);

  try {
    let output = "";

    for await (const chunk of child.stdout.setEncoding("utf8")) {
      output += String(chunk);
      const end = output.indexOf("\n");

      if (end !== -1) {
        return output.slice(0, end);
      }
    }

    throw new Error("sandboxed SDK fixture failed to return a report");
  } finally {
    clearTimeout(timer);
    killGroup(child.pid);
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

  const output = await withSandbox(
    process.execPath,
    [resolve("node_modules/jiti/lib/jiti-cli.mjs"), offlineContractPath],
    {
      PI_CLAUDE_PATH: resolve(executable),
      PI_SDK_OFFLINE_CHILD: "1",
      PI_SDK_OFFLINE_PLAN: JSON.stringify(input),
    },
    async (sandboxed) => firstLineThenKill(sandboxed, timeout),
  );

  return report.parse(JSON.parse(output));
}
