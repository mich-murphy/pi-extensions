import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { resolveClaudeExecutable } from "../../sdk/claude-executable";
import { isNetworkJailAvailable, sandboxedOutput, withSandbox } from "../network-jail";
import { readInstalledSdk } from "../release-contract";
import type { GeneratedPlan } from "./cases.native";

const reportLimit = 64_000_000;

export function prerequisites() {
  const executable = resolveClaudeExecutable(process.env);
  const required = process.env.PI_CLAUDE_OFFLINE_GATE === "1";
  const missingExecutable =
    executable === undefined
      ? "the offline SDK contract requires Claude Code on PATH or PI_CLAUDE_PATH"
      : undefined;
  const reason = isNetworkJailAvailable()
    ? missingExecutable
    : "the offline SDK contract needs macOS sandbox-exec or Linux bwrap with --unshare-net";
  if (required && reason !== undefined) {
    throw new Error(reason);
  }
  return {
    executable: executable === undefined ? undefined : resolve(executable),
    reason,
    required,
  };
}

export function fixtureEnv(executable: string) {
  return {
    PATH: `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    PI_CLAUDE_PATH: executable,
    PI_CLAUDE_ALLOW_EXTRA_USAGE: "0",
  };
}

export async function attest(executable: string, required: boolean) {
  const sdk = await readInstalledSdk();
  const stdout = await sandboxedOutput(executable, ["--version"], fixtureEnv(executable), 10_000);
  const version = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)(?=\s|$)/u.exec(stdout.trim());
  if (!version) {
    throw new Error("Claude Code --version did not print a leading numeric version");
  }
  const major = Number(version.groups?.major);
  const minor = Number(version.groups?.minor);
  const patch = Number(version.groups?.patch);
  if (
    major === undefined ||
    minor === undefined ||
    patch === undefined ||
    ![major, minor, patch].every((part) => Number.isSafeInteger(part)) ||
    major < 2 ||
    (major === 2 && (minor < 1 || (minor === 1 && patch < 317)))
  ) {
    throw new Error("Claude Code must be 2.1.317 or newer");
  }
  if (required && version[0] !== sdk.claudeCodeVersion) {
    throw new Error(
      `Agent SDK ${sdk.version} expects Claude Code ${sdk.claudeCodeVersion}; found ${version[0]}`,
    );
  }
  return { sdkVersion: sdk.version, version: version[0], executable };
}

export async function firstReport(
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  timeout = 45_000,
) {
  return withSandbox(
    process.execPath,
    args,
    env,
    async ({ file, args: jailed, cwd, env: isolated }) => {
      const child = spawn(file, jailed, {
        cwd,
        env: isolated,
        detached: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
      const closed = Promise.withResolvers<undefined>();
      const report = Promise.withResolvers<string>();
      const missing = () => {
        report.reject(new Error("sandboxed SDK fixture failed to return a report"));
      };
      child.once("error", missing);
      child.once("close", () => {
        closed.resolve(undefined);
        missing();
      });
      let output = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        const newline = output.indexOf("\n");
        if (output.length > reportLimit) {
          report.reject(
            new Error(`sandboxed SDK fixture report exceeded ${reportLimit} characters`),
          );
        } else if (newline >= 0) {
          report.resolve(output.slice(0, newline));
        }
      });
      const deadline = AbortSignal.timeout(timeout);
      deadline.addEventListener("abort", missing, { once: true });
      try {
        const line = await report.promise;
        try {
          return z.json().parse(JSON.parse(line));
        } catch {
          throw new Error("sandboxed SDK fixture returned invalid JSON");
        }
      } finally {
        deadline.removeEventListener("abort", missing);
        await stopGroup(child.pid, closed.promise);
      }
    },
  );
}

export async function launchDriver(executable: string, sample: GeneratedPlan) {
  return firstReport(
    [
      resolve("node_modules/jiti/lib/jiti-cli.mjs"),
      resolve(import.meta.dirname, "driver.native.ts"),
    ],
    {
      ...fixtureEnv(executable),
      JITI_FS_CACHE: "0",
      NODE_DISABLE_COMPILE_CACHE: "1",
      PI_SDK_OFFLINE_CHILD: "1",
      PI_SDK_OFFLINE_SAMPLE: JSON.stringify(sample),
    },
  );
}

async function stopGroup(pid: number | undefined, closed: Promise<undefined>) {
  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        (error.code === "ESRCH" || error.code === "EPERM")
      )) {
        throw error;
      }
    }
  }
  const bound = AbortSignal.timeout(5000);
  const expired = Promise.withResolvers<undefined>();
  const fail = () => {
    expired.reject(new Error("sandboxed SDK fixture did not close after group shutdown"));
  };
  bound.addEventListener("abort", fail, { once: true });
  try {
    await Promise.race([closed, expired.promise]);
  } finally {
    bound.removeEventListener("abort", fail);
  }
}
