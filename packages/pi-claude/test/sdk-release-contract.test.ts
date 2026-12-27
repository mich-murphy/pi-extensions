import { resolve } from "node:path";
import { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import {
  isBelowMinimumClaudeCode,
  MIN_CLAUDE_CODE_VERSION,
  resolveClaudeExecutable,
} from "../sdk/claude-executable";
import { sandboxedOutput } from "./offline-sdk-launcher";
import { AGENT_SDK_PACKAGE, readInstalledSdk, readJson } from "./release-contract";

const decodePackage = Schema.decodeUnknownSync(
  Schema.Struct({ dependencies: Schema.Struct({ [AGENT_SDK_PACKAGE]: Schema.String }) }),
);

const decodeLock = Schema.decodeUnknownSync(
  Schema.Struct({
    packages: Schema.Record(
      Schema.String,
      Schema.Struct({ version: Schema.optional(Schema.String) }),
    ),
  }),
);

async function readSandboxedClaudeVersion(executable: string): Promise<string> {
  const output = await sandboxedOutput(resolve(executable), ["--version"], {}, 10_000);
  const version = /^\d+\.\d+\.\d+/u.exec(output.trim())?.[0];

  assert(version !== undefined, `could not parse Claude Code version from ${output.trim()}`);

  return version;
}

describe("claude SDK release contract", () => {
  test("pins and locks the installed SDK version", async () => {
    const installed = await readInstalledSdk();

    const packageMetadata = decodePackage(
      await readJson(new URL("../package.json", import.meta.url)),
    );

    const lock = decodeLock(await readJson(new URL("../../../package-lock.json", import.meta.url)));

    expect(packageMetadata.dependencies[AGENT_SDK_PACKAGE], "exact package.json pin").toBe(
      installed.version,
    );
    expect(lock.packages[`node_modules/${AGENT_SDK_PACKAGE}`]?.version, "lockfile").toBe(
      installed.version,
    );
  });

  test("overrides every SDK platform binary with the empty stub", async () => {
    const root = Schema.decodeUnknownSync(
      Schema.Struct({
        overrides: Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
        ),
      }),
    )(await readJson(new URL("../../../package.json", import.meta.url)));

    const lock = Schema.decodeUnknownSync(
      Schema.Struct({
        packages: Schema.Record(
          Schema.String,
          Schema.Struct({
            link: Schema.optional(Schema.Boolean),
            resolved: Schema.optional(Schema.String),
            optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
          }),
        ),
      }),
    )(await readJson(new URL("../../../package-lock.json", import.meta.url)));

    const sdkEntry = Schema.decodeUnknownSync(
      Schema.Struct({ optionalDependencies: Schema.Record(Schema.String, Schema.String) }),
    )(lock.packages[`node_modules/${AGENT_SDK_PACKAGE}`]);

    const platforms = Object.keys(sdkEntry.optionalDependencies);
    const stub = "file:./packages/pi-claude/vendor/no-bundled-claude";

    expect(platforms).toHaveLength(8);
    expect(
      platforms.map((name) => [
        name,
        root.overrides[name],
        lock.packages[`node_modules/${name}`]?.link,
      ]),
    ).toStrictEqual(platforms.map((name) => [name, stub, true]));
    expect(
      platforms.map((name) => lock.packages[`node_modules/${name}`]?.resolved),
      "the stub link must not resolve under node_modules/@anthropic-ai/claude-agent-sdk/, or Renovate deletes it as part of the SDK and its lockfile update fails",
    ).toStrictEqual(platforms.map(() => "packages/pi-claude/vendor/no-bundled-claude"));
  });

  test(
    "matches the offline gate Claude Code binary to the installed SDK",
    { timeout: 15_000 },
    async (context) => {
      context.skip(process.env.PI_CLAUDE_OFFLINE_GATE !== "1", "requires PI_CLAUDE_OFFLINE_GATE=1");
      const installed = await readInstalledSdk();
      const executable = resolveClaudeExecutable();

      assert(
        executable !== undefined,
        "PI_CLAUDE_OFFLINE_GATE=1 requires Claude Code on PATH or PI_CLAUDE_PATH",
      );

      const version = await readSandboxedClaudeVersion(executable);

      expect(
        version,
        "offline gate Claude Code version must match the installed SDK claudeCodeVersion",
      ).toBe(installed.claudeCodeVersion);
      expect(
        isBelowMinimumClaudeCode(version),
        `Claude Code ${version} must be >= ${MIN_CLAUDE_CODE_VERSION}`,
      ).toBe(false);
    },
  );
});
