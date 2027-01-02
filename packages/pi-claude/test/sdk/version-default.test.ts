import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { ClaudeSdkVersionSources, inspectClaudeSdkVersions } from "../../sdk-version-status";
import { resolveClaudeExecutable } from "../../sdk/claude-executable";
import { readInstalledSdk } from "../release-contract";
import { withWorkspace } from "../support/workspace";

const versions = async () =>
  Effect.runPromise(inspectClaudeSdkVersions().pipe(Effect.provide(ClaudeSdkVersionSources.layer)));

describe("Installed Claude Code version probe", () => {
  test("probes only the selected executable with --version and reports the installed SDK metadata", async () => {
    await withWorkspace(async ({ cwd }) => {
      const executable = join(cwd, "claude with spaces");
      const log = join(cwd, "version-args.txt");
      await writeFile(
        executable,
        `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("  2.1.317 (Claude Code)  \\n");
`,
        { mode: 0o700 },
      );
      process.env.PI_CLAUDE_PATH = executable;

      const sdk = await readInstalledSdk();
      await expect(versions()).resolves.toMatchObject({
        agentSdk: sdk.version,
        expectedClaudeCode: sdk.claudeCodeVersion,
        installedClaudeCode: "2.1.317",
        claudePath: executable,
        belowMinimum: false,
      });
      expect(JSON.parse(await readFile(log, "utf8"))).toStrictEqual(["--version"]);
      const output = await Effect.runPromise(
        Effect.gen(function* () {
          const sources = yield* ClaudeSdkVersionSources;
          return yield* sources.readInstalledClaudeVersion();
        }).pipe(Effect.provide(ClaudeSdkVersionSources.layer)),
      );
      expect(output).toBe("2.1.317 (Claude Code)");
    });
  });

  test("a real unsuccessful probe reports a startup problem, not a timeout", async () => {
    await withWorkspace(async ({ cwd }) => {
      const executable = join(cwd, "claude");
      await writeFile(
        executable,
        `#!${process.execPath}
process.exitCode = 4;
`,
        { mode: 0o700 },
      );
      process.env.PI_CLAUDE_PATH = executable;
      const version = versions();
      await expect(version).rejects.toMatchObject({
        reason: "failed",
        cause: { code: 4, killed: false },
      });
      await expect(version).rejects.toThrow(/check that `claude` starts/iu);
    });
  });

  test("requires PATH or an explicit executable override", async () => {
    await withWorkspace(async ({ cwd }) => {
      const executable = join(cwd, "claude");
      await writeFile(executable, "offline fixture", { mode: 0o700 });
      expect(resolveClaudeExecutable({}, "darwin")).toBeUndefined();
      expect(resolveClaudeExecutable({ PATH: cwd }, "darwin")).toBe(executable);
      expect(resolveClaudeExecutable({ PI_CLAUDE_PATH: executable }, "darwin")).toBe(executable);
    });
  });

  test("reports a missing executable instead of starting a version probe", async () => {
    await withWorkspace(async () => {
      await expect(versions()).rejects.toMatchObject({
        reason: "not-installed",
        cause: { code: "ENOENT", message: "claude not found" },
      });
    });
  });
});
