import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { parseCacheDiagnosticsMode } from "../cache-diagnostics";
import { resolveClaudeExecutable } from "../sdk/claude-executable";
import { extraUsageAllowed, subscriptionEnvironment } from "../sdk/subscription-environment";

type Environment = Record<string, string | undefined>;
type Reader = (env: Environment) => string | boolean | undefined | { readonly file: string };

function readers(directory: string, suffix: string) {
  const first = join(directory, "first");
  const second = join(directory, "second");
  return [
    [
      "PATH",
      (env) => resolveClaudeExecutable({ ...env, PATH: "" }),
      first,
      second,
      join(directory, "missing"),
    ],
    [
      "ENTRYPOINT",
      (env) => subscriptionEnvironment(env).CLAUDE_CODE_ENTRYPOINT,
      `old-${suffix}`,
      `new-${suffix}`,
      "claude-reserved",
    ],
    [
      "CLI_CACHE",
      (env) => subscriptionEnvironment(env).DISABLE_PROMPT_CACHING,
      "1",
      "1",
      "invalid",
    ],
    ["ALLOW_EXTRA_USAGE", extraUsageAllowed, "1", "1", "invalid"],
    ["CACHE_DIAGNOSTICS", parseCacheDiagnosticsMode, "1", "1", "invalid"],
    ["CACHE_DIAGNOSTICS_FILE", parseCacheDiagnosticsMode, first, second, `relative-${suffix}`],
  ] satisfies ReadonlyArray<readonly [string, Reader, string, string, string]>;
}

function checkReader(
  tc: TestCase,
  [name, read, oldValue, newValue, invalid]: ReturnType<typeof readers>[number],
) {
  const modern = `PI_CLAUDE_${name}`;
  const legacy = `PI_CLAUDE_SDK_${name === "PATH" ? "CLAUDE_PATH" : name}`;
  const conflicting = tc.draw(sampledFrom(["0", invalid, newValue]), `${name} modern value`);
  const inherited = tc.draw(sampledFrom(["", "0", oldValue, invalid]), `${name} legacy value`);
  for (const value of [oldValue, inherited]) {
    expect(read({ [legacy]: value }), `${name} old-only fallback`).toStrictEqual(
      read({ [modern]: value }),
    );
  }
  expect(read({ [modern]: "", [legacy]: oldValue }), `${name} empty masks legacy`).toStrictEqual(
    read({ [modern]: "" }),
  );
  expect(
    read({ [modern]: conflicting, [legacy]: oldValue }),
    `${name} explicit masks legacy`,
  ).toStrictEqual(read({ [modern]: conflicting }));
}

describe("compatibility environment names", () => {
  test("consults each compatibility name only when the current setting is absent", () => {
    const directory = mkdtempSync(join(tmpdir(), "claude-legacy-names-"));
    try {
      for (const file of ["first", "second"]) {
        writeFileSync(join(directory, file), "", { mode: 0o700 });
      }
      assertHegel(propertySettings(75), (tc) => {
        const suffix = tc.draw(
          text({ alphabet: "abcdefghijklmnopqrstuvwxyz", maxSize: 8 }),
          "entrypoint and diagnostic suffix",
        );
        for (const reader of readers(directory, suffix)) {
          checkReader(tc, reader);
        }
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
