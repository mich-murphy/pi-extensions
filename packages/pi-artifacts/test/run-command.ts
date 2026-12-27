import { spawnSync } from "node:child_process";
import type { Exec } from "../snapshot.ts";

const environment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

export const runCommand: Exec = async (command, args, options) => {
  const { status, stderr, stdout } = spawnSync(command, args, {
    cwd: options?.cwd,
    env: { ...environment, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    encoding: "utf8",
  });

  return { stdout, stderr, code: status ?? 127, killed: false, truncated: false };
};

export async function git(directory: string, ...args: Array<string>): Promise<void> {
  const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  const { code, stderr } = await runCommand("git", ["-C", directory, ...identity, ...args]);

  if (code !== 0) {
    throw new Error(stderr);
  }
}
