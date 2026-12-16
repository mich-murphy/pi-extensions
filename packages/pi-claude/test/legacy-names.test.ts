import process from "node:process";
import { describe, expect, test } from "vitest";
import { parseCacheDiagnosticsMode } from "../cache-diagnostics";
import { resolveClaudeExecutable } from "../sdk/claude-executable";
import { extraUsageAllowed, subscriptionEnvironment } from "../sdk/subscription-environment";

describe("environment variables renamed from PI_CLAUDE_SDK_*", () => {
  test("every reader honours the legacy name", () => {
    expect(
      resolveClaudeExecutable(
        { PI_CLAUDE_SDK_CLAUDE_PATH: process.execPath, PATH: "" },
        process.platform,
      ),
    ).toBe(process.execPath);
    expect(extraUsageAllowed({ PI_CLAUDE_SDK_ALLOW_EXTRA_USAGE: "1" })).toBe(true);
    expect(
      extraUsageAllowed({ PI_CLAUDE_SDK_ALLOW_EXTRA_USAGE: "1", PI_CLAUDE_ALLOW_EXTRA_USAGE: "0" }),
    ).toBe(false);
    expect(parseCacheDiagnosticsMode({ PI_CLAUDE_SDK_CACHE_DIAGNOSTICS: "1" })).toBe("enabled");
    expect(
      parseCacheDiagnosticsMode({ PI_CLAUDE_SDK_CACHE_DIAGNOSTICS_FILE: "/tmp/c" }),
    ).toStrictEqual({ file: "/tmp/c" });
    expect(
      subscriptionEnvironment({ PI_CLAUDE_SDK_CLI_CACHE: "1" }).DISABLE_PROMPT_CACHING,
    ).toBeUndefined();
  });
});
