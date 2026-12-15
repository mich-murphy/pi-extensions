import { spawn } from "node:child_process";

export type Ran = { readonly code: number; readonly stdout: string; readonly stderr: string };

export type RunOptions = {
  readonly cwd?: string;
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStdout?: (chunk: string) => void;
};

export async function run(
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Promise<Ran> {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? 0,
    signal: options.signal,
    killSignal: "SIGTERM",
  });
  let stdout = "";
  let stderr = "";

  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    options.onStdout?.(chunk);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });

  const code = await new Promise<number>((resolve, reject) => {
    child.once("close", (status: number | null) => {
      resolve(status ?? 1);
    });
    child.once("error", (error) => {
      if (error.name !== "AbortError") {
        reject(error);
      }
    });
  });

  return { code, stdout, stderr };
}

export async function git(cwd: string, args: ReadonlyArray<string>): Promise<string> {
  const ran = await run("git", args, { cwd });

  if (ran.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  }

  return ran.stdout;
}
