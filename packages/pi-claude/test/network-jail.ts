import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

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

export type SandboxedCommand = {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
};

export async function withSandbox<T>(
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

    const [file, ...jailArgs] = networkJail(profile) ?? [];

    if (file === undefined) {
      throw new Error("no network jail is available: needs macOS sandbox-exec or Linux bwrap");
    }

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
