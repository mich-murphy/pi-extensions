import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import { withPolicyDirectory } from "./policy-property-fixture";

export async function withDiscoveryDirectory<T>(
  run: (root: string, agentDir: string) => Promise<T>,
): Promise<T> {
  return withPolicyDirectory(async (root) => {
    const agentDir = join(root, "agent");
    vi.stubEnv("HOME", root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    try {
      return await run(root, agentDir);
    } finally {
      vi.unstubAllEnvs();
    }
  });
}

export function fixtureGit(home: string, cwd: string, args: ReadonlyArray<string>) {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
}

export function writeDiscoveryFile(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  return path;
}
