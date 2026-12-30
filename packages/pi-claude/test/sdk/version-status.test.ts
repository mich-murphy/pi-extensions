import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import { integers, just, oneOf, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings";
import {
  ClaudeSdkVersionSources,
  formatClaudeSdkVersionStatus,
  inspectClaudeSdkVersions,
} from "../../sdk-version-status";
import type { ClaudeSdkVersionReads } from "../../sdk-version-status";

async function inspect(reads: ClaudeSdkVersionReads) {
  return Effect.runPromise(
    inspectClaudeSdkVersions().pipe(Effect.provide(ClaudeSdkVersionSources.fromReads(reads))),
  );
}

function metadata(expected: string, sdk = "0.3.227") {
  return JSON.stringify({ version: sdk, claudeCodeVersion: expected });
}

async function versions(installed: string, expected: string, claudePath?: string) {
  return inspect({
    readSdkPackageMetadata: async () => metadata(expected),
    readInstalledClaudeVersion: async () => installed,
    readClaudePath: () => claudePath,
  });
}

const wrappers = [
  (version: string) => version,
  (version: string) => `v${version}`,
  (version: string) => `${version} (Claude Code)`,
  (version: string) => `claude ${version} stable\n`,
];
const versionPart = oneOf(
  integers({ minValue: 0, maxValue: 2 }),
  integers({ minValue: 0, maxValue: 3000 }),
);
const triple = tuples(versionPart, versionPart, versionPart);
const rank = ([major, minor, patch]: readonly [number, number, number]) =>
  (major * 3001 + minor) * 3001 + patch;
const unsafeParts = ["9007199254740992", "9007199254740993", "99999999999999999999"];
const unsafeVersions = unsafeParts.flatMap((part) => [`${part}.2.3`, `1.${part}.3`, `1.2.${part}`]);
const installedParseMessage =
  "`claude --version` printed an unexpected format. Run `claude update`.";
const expectedParseMessage =
  "pi-claude's Agent SDK lists a Claude Code version it cannot read. Reinstall pi-claude.";

function parseFailure(source: "installed" | "expected", message: string) {
  return { _tag: "ClaudeVersionParseError", source, message };
}

const metadataFailure = {
  _tag: "ClaudeSdkMetadataError",
  message: "Could not read the Claude Agent SDK package version. Reinstall pi-claude.",
};

async function failRead(error: Error): Promise<string> {
  throw error;
}

describe("Claude Code version status", () => {
  test("compares wrapped versions numerically in both directions and keeps the declared expected text", async () => {
    await new Hegel(async (tc) => {
      const a = tc.draw(triple, "first three version parts");
      const b = tc.draw(oneOf(just(a), triple), "second three version parts");
      const aVersion = a.join(".");
      const bVersion = b.join(".");
      const aText = tc.draw(sampledFrom(wrappers), "first wrapper")(aVersion);
      const bText = tc.draw(sampledFrom(wrappers), "second wrapper")(bVersion);
      const ab = await versions(aText, bText);
      const ba = await versions(bText, aText);
      assert.deepEqual(
        [
          [ab.installedClaudeCode, ab.expectedClaudeCode, ab.updateSuggested],
          [ba.installedClaudeCode, ba.expectedClaudeCode, ba.updateSuggested],
        ],
        [
          [aVersion, bText, rank(a) > rank(b)],
          [bVersion, aText, rank(b) > rank(a)],
        ],
      );
    })
      .settings(propertySettings())
      .run();
  });

  test.each(unsafeVersions)(
    "rejects the unsafe component in %s whether installed or expected",
    async (version) => {
      await expect(versions(`${version} (Claude Code)`, "2.1.0")).rejects.toMatchObject(
        parseFailure("installed", installedParseMessage),
      );
      await expect(versions("2.1.0", version)).rejects.toMatchObject(
        parseFailure("expected", expectedParseMessage),
      );
    },
  );

  test.each(["9007199254740991.0.0", "2.9007199254740991.0", "2.1.9007199254740991"])(
    "accepts the largest safe component in %s and compares it accurately",
    async (version) => {
      await expect(versions(`${version} (Claude Code)`, "2.1.0")).resolves.toMatchObject({
        installedClaudeCode: version,
        updateSuggested: true,
      });
      await expect(versions("2.1.0", version)).resolves.toMatchObject({
        expectedClaudeCode: version,
        updateSuggested: false,
      });
    },
  );

  test("renders both warnings when the executable is newer than the bundle but below Pi's minimum", async () => {
    const status = await versions("2.1.251 (Claude Code)", "2.1.227", "/opt/claude");
    expect(formatClaudeSdkVersionStatus(status)).toBe(
      [
        "Agent SDK: 0.3.227",
        "Claude Code path: /opt/claude",
        "Installed Claude Code: 2.1.251 (minimum 2.1.317)",
        "Claude Code expected by the Agent SDK: 2.1.227",
        "Claude Code is too old: run `claude update`.",
        "The installed Claude Code is newer. Update the pinned Agent SDK and npmDepsHash.",
      ].join("\n"),
    );
  });

  test.each(["2.1.317", "2.1.318"])(
    "at the minimum, reports no update warning when the bundle expects %s",
    async (expected) => {
      const status = await versions("claude 2.1.317 stable\n", expected);
      expect(formatClaudeSdkVersionStatus(status)).toBe(
        [
          "Agent SDK: 0.3.227",
          "Claude Code path: not found",
          "Installed Claude Code: 2.1.317 (minimum 2.1.317)",
          `Claude Code expected by the Agent SDK: ${expected}`,
          "The Agent SDK bundle is not older than the installed Claude Code.",
        ].join("\n"),
      );
    },
  );

  test.each(wrappers.map((wrap) => [wrap("2.1.251")]))(
    "does not suggest an SDK update for the same version spelled %j",
    async (wrapped) => {
      await expect(versions(wrapped, "2.1.251")).resolves.toMatchObject({
        installedClaudeCode: "2.1.251",
        updateSuggested: false,
      });
    },
  );

  test.each([
    ["metadata cannot be read", async (): Promise<string> => failRead(new Error("EACCES"))],
    ["metadata is malformed JSON", async (): Promise<string> => "{not json"],
    ["the SDK version is missing", async (): Promise<string> => '{"claudeCodeVersion":"2.1.317"}'],
    ["the expected version is missing", async (): Promise<string> => '{"version":"0.3.227"}'],
    [
      "the SDK version is not a string",
      async (): Promise<string> => '{"version":227,"claudeCodeVersion":"2.1.317"}',
    ],
    [
      "the expected version is not a string",
      async (): Promise<string> => '{"version":"0.3.227","claudeCodeVersion":317}',
    ],
  ] as const)(
    "reports a safe metadata error without probing the executable when %s",
    async (_name, readSdkPackageMetadata) => {
      const probes: Array<string> = [];
      await expect(
        inspect({
          readSdkPackageMetadata,
          readInstalledClaudeVersion: async () => {
            probes.push("version");
            return "2.1.317";
          },
        }),
      ).rejects.toMatchObject(metadataFailure);
      expect(probes).toStrictEqual([]);
    },
  );

  test.each([
    [
      "not-installed",
      Object.assign(new Error("missing"), { code: "ENOENT" }),
      "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
    ],
    [
      "timed-out",
      Object.assign(new Error("killed"), { killed: true }),
      "`claude --version` did not answer within 3s. Check that `claude` starts.",
    ],
    [
      "failed",
      new Error("exit 1: secret"),
      "`claude --version` failed. Check that `claude` starts.",
    ],
  ] as const)("reports a safe version-probe error for %s", async (reason, error, message) => {
    await expect(
      inspect({
        readSdkPackageMetadata: async () => metadata("2.1.317"),
        readInstalledClaudeVersion: async () => failRead(error),
      }),
    ).rejects.toMatchObject({
      _tag: "ClaudeInstalledVersionError",
      reason,
      message,
    });
  });

  test("does not render the private contents of unexpected version output", async () => {
    const output = `secret-token\u001b[31m ${"x".repeat(200)}\nsecond line`;
    await expect(versions(output, "2.1.317")).rejects.toMatchObject(
      parseFailure("installed", installedParseMessage),
    );
  });

  test("distinguishes an unreadable expected version from unreadable CLI output", async () => {
    await expect(versions("2.1.317", "PRIVATE_EXPECTED_VERSION")).rejects.toMatchObject(
      parseFailure("expected", expectedParseMessage),
    );
  });
});
