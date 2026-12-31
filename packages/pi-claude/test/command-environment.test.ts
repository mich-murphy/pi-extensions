import process from "node:process";
import { describe, expect, test, vi } from "vitest";
import { parseCacheDiagnosticsMode } from "../cache-diagnostics";
import { extraUsageAllowed, subscriptionEnvironment } from "../sdk/subscription-environment";
import { withStderr } from "./support/diagnostics";

const forced = {
  CLAUDE_AGENT_SDK_CLIENT_APP: "pi-coding-agent-provider/0.1.0",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  ENABLE_TOOL_SEARCH: "false",
  CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "0",
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
};
const defaults = {
  ...forced,
  CLAUDE_CODE_ENTRYPOINT: "pi-claude",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1",
};
const defaultCache = {
  DISABLE_PROMPT_CACHING: "1",
  ANTHROPIC_BETAS: "extended-cache-ttl-2025-04-11",
};

describe("Claude environment", () => {
  test("projects the complete subscription environment without mutation or logging", async () => {
    const source = Object.freeze({
      PATH: "/fixture/bin",
      CLAUDE_CONFIG_DIR: "/fixture/config",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth",
      FIXTURE_KEEP: "unrelated",
      FIXTURE_UNDEFINED: undefined,
      ANTHROPIC_BASE_URL: "https://fixture.invalid",
      ANTHROPIC_API_KEY: "synthetic-key",
      ANTHROPIC_AUTH_TOKEN: "synthetic-auth",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      CLAUDE_CODE_SIMPLE: "1",
      CLAUDE_CODE_EFFORT_LEVEL: "low",
      MCP_TOOL_TIMEOUT: "50",
      CLAUDE_CODE_MAX_RETRIES: "3",
      CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: "2",
      CLAUDE_CODE_RETRY_WATCHDOG: "1",
      CLAUDE_CODE_RETRY_WATCHDOG_SCOPE: "all",
      CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS: "11",
      CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS: "12",
      CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS: "13",
      CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS: "14",
      CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS: "15",
      CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS: "16",
      CLAUDE_AGENT_SDK_CLIENT_APP: "other-client",
      CLAUDE_CODE_ENTRYPOINT: "other-client",
      DISABLE_AUTO_COMPACT: "0",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "0",
      ENABLE_TOOL_SEARCH: "true",
      CLAUDE_CODE_ENABLE_AWAY_SUMMARY: "1",
      CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "0",
      CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "0",
      CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "0",
      CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "0",
    });
    const before = { ...source };
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await withStderr(async (writes) => {
        expect(subscriptionEnvironment(source)).toStrictEqual({
          ...defaults,
          ...defaultCache,
          PATH: "/fixture/bin",
          CLAUDE_CONFIG_DIR: "/fixture/config",
          CLAUDE_CODE_OAUTH_TOKEN: "synthetic-oauth",
          FIXTURE_KEEP: "unrelated",
          FIXTURE_UNDEFINED: undefined,
        });
        expect(writes).toStrictEqual([]);
      });
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
    }
    expect(source).toStrictEqual(before);
  });

  test.each([
    [
      "defaults",
      {
        DISABLE_ERROR_REPORTING: undefined,
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_AUTH_TOKEN: "",
      },
      { ...defaults, ...defaultCache },
    ],
    [
      "explicit background settings",
      {
        DISABLE_ERROR_REPORTING: "",
        DISABLE_AUTOUPDATER: "0",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "",
      },
      {
        ...defaults,
        ...defaultCache,
        DISABLE_ERROR_REPORTING: "",
        DISABLE_AUTOUPDATER: "0",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "",
      },
    ],
    [
      "explicit background settings with CLI caching",
      {
        PI_CLAUDE_CLI_CACHE: "1",
        DISABLE_ERROR_REPORTING: "0",
        DISABLE_AUTOUPDATER: "",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "0",
        ANTHROPIC_API_KEY: "synthetic-key",
      },
      {
        ...defaults,
        PI_CLAUDE_CLI_CACHE: "1",
        DISABLE_ERROR_REPORTING: "0",
        DISABLE_AUTOUPDATER: "",
        CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "0",
      },
    ],
    [
      "credential names in mixed case",
      {
        Anthropic_Api_Key: "synthetic-key",
        anthropic_auth_token: "synthetic-auth",
        Anthropic_Base_Url: "https://fixture.invalid",
        Claude_Code_Use_Bedrock: "1",
        Fixture_Keep: "unrelated",
      },
      { ...defaults, ...defaultCache, Fixture_Keep: "unrelated" },
    ],
  ] as const)("preserves the whole environment with %s", (_case, values, expected) => {
    const source = Object.freeze({ ...values });
    expect(subscriptionEnvironment(source)).toStrictEqual(expected);
    expect(source).toStrictEqual(values);
  });

  const maxEntrypoint = `p.${"a".repeat(62)}`;
  test.each([
    ["unset", undefined, "pi-claude"],
    ["one digit", "7", "7"],
    ["mixed separators", "a-1.b_c", "a-1.b_c"],
    ["64 characters", maxEntrypoint, maxEntrypoint],
    ["65 letters", "x".repeat(65), "pi-claude"],
    ["65 characters with a trailing digit", `${maxEntrypoint}0`, "pi-claude"],
    ["empty", "", "pi-claude"],
    ["leading dot", ".fixture", "pi-claude"],
    ["leading underscore", "_fixture", "pi-claude"],
    ["leading hyphen", "-fixture", "pi-claude"],
    ["uppercase", "fixtureX", "pi-claude"],
    ["NUL", "fixture\0x", "pi-claude"],
    ["line feed", "fixture\n", "pi-claude"],
    ["space", "fixture x", "pi-claude"],
    ["non-ASCII", "fixturé", "pi-claude"],
    ["slash", "fixture/x", "pi-claude"],
    ["Claude identity prefix", "claude-fixture", "pi-claude"],
    ["remote identity prefix", "remote_x", "pi-claude"],
    ["Claude near-prefix", "claude_fixture", "claude_fixture"],
    ["remote near-prefix", "remote-x", "remote-x"],
    ...[
      "cli",
      "mcp",
      "sdk-cli",
      "sdk-ts",
      "sdk-py",
      "claude-vscode",
      "claude-desktop",
      "claude-desktop-3p",
      "local-agent",
    ].map((reserved) => [reserved, reserved, "pi-claude"] as const),
  ] as const)("chooses an honest entrypoint for %s", (_case, override, label) => {
    const source = Object.freeze({
      CLAUDE_CODE_ENTRYPOINT: "other-client",
      PI_CLAUDE_ENTRYPOINT: override,
    });
    expect(subscriptionEnvironment(source)).toStrictEqual({
      ...defaults,
      ...defaultCache,
      CLAUDE_CODE_ENTRYPOINT: label,
      PI_CLAUDE_ENTRYPOINT: override,
    });
    expect(source).toStrictEqual({
      CLAUDE_CODE_ENTRYPOINT: "other-client",
      PI_CLAUDE_ENTRYPOINT: override,
    });
  });

  const messyBetas =
    " first ,\t, extended-cache-ttl-2025-04-11, second,first,extended-cache-ttl-2025-04-11 ,";
  const inheritedCache = {
    ANTHROPIC_BETAS: messyBetas,
    DISABLE_PROMPT_CACHING: "0",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    FORCE_PROMPT_CACHING_5M: "0",
    ENABLE_PROMPT_CACHING_1H: "1",
  };

  test.each([
    ["no escape", undefined, undefined, "1", "first,extended-cache-ttl-2025-04-11,second"],
    ["legacy escape", undefined, "1", "0", messyBetas],
    ["modern escape overrides legacy off", "1", "0", "0", messyBetas],
    [
      "modern off overrides legacy escape",
      "0",
      "1",
      "1",
      "first,extended-cache-ttl-2025-04-11,second",
    ],
    [
      "modern empty overrides legacy escape",
      "",
      "1",
      "1",
      "first,extended-cache-ttl-2025-04-11,second",
    ],
    [
      "non-exact modern escape overrides legacy escape",
      " 1",
      "1",
      "1",
      "first,extended-cache-ttl-2025-04-11,second",
    ],
  ] as const)(
    "projects CLI cache flags and betas with %s",
    (_case, modern, legacy, disable, betas) => {
      const source = Object.freeze({
        ...inheritedCache,
        PI_CLAUDE_CLI_CACHE: modern,
        PI_CLAUDE_SDK_CLI_CACHE: legacy,
      });
      const before = { ...source };
      expect(subscriptionEnvironment(source)).toStrictEqual({
        ...defaults,
        PI_CLAUDE_CLI_CACHE: modern,
        PI_CLAUDE_SDK_CLI_CACHE: legacy,
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
        FORCE_PROMPT_CACHING_5M: "0",
        ENABLE_PROMPT_CACHING_1H: "1",
        DISABLE_PROMPT_CACHING: disable,
        ANTHROPIC_BETAS: betas,
      });
      expect(source).toStrictEqual(before);
    },
  );

  test.each([
    ["first, , second, first", "first,second,extended-cache-ttl-2025-04-11"],
    [", \t ,", "extended-cache-ttl-2025-04-11"],
  ])("appends the extended beta when it is absent from %j", (input, expected) => {
    expect(subscriptionEnvironment(Object.freeze({ ANTHROPIC_BETAS: input }))).toStrictEqual({
      ...defaults,
      DISABLE_PROMPT_CACHING: "1",
      ANTHROPIC_BETAS: expected,
    });
  });

  test("leaves absent cache variables absent and explicit empty values intact under the escape", () => {
    expect(subscriptionEnvironment(Object.freeze({ PI_CLAUDE_CLI_CACHE: "1" }))).toStrictEqual({
      ...defaults,
      PI_CLAUDE_CLI_CACHE: "1",
    });
    expect(
      subscriptionEnvironment(
        Object.freeze({
          PI_CLAUDE_CLI_CACHE: "1",
          DISABLE_PROMPT_CACHING: "",
          ANTHROPIC_BETAS: "",
        }),
      ),
    ).toStrictEqual({
      ...defaults,
      PI_CLAUDE_CLI_CACHE: "1",
      DISABLE_PROMPT_CACHING: "",
      ANTHROPIC_BETAS: "",
    });
  });

  const legacy = {
    PI_CLAUDE_SDK_ENTRYPOINT: "old-s",
    PI_CLAUDE_SDK_ALLOW_EXTRA_USAGE: "1",
    PI_CLAUDE_SDK_CACHE_DIAGNOSTICS: "1",
    PI_CLAUDE_SDK_CACHE_DIAGNOSTICS_FILE: "/tmp/c",
  };

  test.each([
    ["only legacy", legacy, "old-s", true, { file: "/tmp/c" }],
    [
      "only modern",
      {
        PI_CLAUDE_ENTRYPOINT: "old-s",
        PI_CLAUDE_ALLOW_EXTRA_USAGE: "1",
        PI_CLAUDE_CACHE_DIAGNOSTICS: "1",
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "/tmp/c",
      },
      "old-s",
      true,
      { file: "/tmp/c" },
    ],
    [
      "modern empty strings",
      {
        ...legacy,
        PI_CLAUDE_ENTRYPOINT: "",
        PI_CLAUDE_ALLOW_EXTRA_USAGE: "",
        PI_CLAUDE_CACHE_DIAGNOSTICS: "",
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "",
      },
      "pi-claude",
      false,
      "disabled",
    ],
    [
      "modern zeroes",
      {
        ...legacy,
        PI_CLAUDE_ENTRYPOINT: "0",
        PI_CLAUDE_ALLOW_EXTRA_USAGE: "0",
        PI_CLAUDE_CACHE_DIAGNOSTICS: "0",
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "0",
      },
      "0",
      false,
      { file: "0" },
    ],
    [
      "modern invalid flags",
      {
        ...legacy,
        PI_CLAUDE_ENTRYPOINT: "claude-reserved",
        PI_CLAUDE_ALLOW_EXTRA_USAGE: "invalid",
        PI_CLAUDE_CACHE_DIAGNOSTICS: "invalid",
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "",
      },
      "pi-claude",
      false,
      "disabled",
    ],
    [
      "second modern values",
      {
        ...legacy,
        PI_CLAUDE_ENTRYPOINT: "new-s",
        PI_CLAUDE_ALLOW_EXTRA_USAGE: "1",
        PI_CLAUDE_CACHE_DIAGNOSTICS: "1",
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "relative.jsonl",
      },
      "new-s",
      true,
      { file: "relative.jsonl" },
    ],
  ] as const)(
    "resolves entrypoint, Extra Usage and diagnostic paths with %s",
    (_case, env, label, allowed, diagnostics) => {
      const source = Object.freeze({ ...env });
      expect(subscriptionEnvironment(source)).toStrictEqual({
        ...defaults,
        ...defaultCache,
        ...env,
        CLAUDE_CODE_ENTRYPOINT: label,
      });
      expect(extraUsageAllowed(source)).toBe(allowed);
      expect(parseCacheDiagnosticsMode(source)).toStrictEqual(diagnostics);
      expect(source).toStrictEqual(env);
    },
  );

  test.each([
    ["legacy flag alone", { PI_CLAUDE_SDK_CACHE_DIAGNOSTICS: "1" }, "enabled"],
    ["modern flag alone", { PI_CLAUDE_CACHE_DIAGNOSTICS: "1" }, "enabled"],
    [
      "modern zero masking legacy on",
      { PI_CLAUDE_CACHE_DIAGNOSTICS: "0", PI_CLAUDE_SDK_CACHE_DIAGNOSTICS: "1" },
      "disabled",
    ],
    [
      "modern on masking legacy zero",
      { PI_CLAUDE_CACHE_DIAGNOSTICS: "1", PI_CLAUDE_SDK_CACHE_DIAGNOSTICS: "0" },
      "enabled",
    ],
    [
      "modern file masking a legacy absolute path",
      {
        PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "/tmp/d",
        PI_CLAUDE_SDK_CACHE_DIAGNOSTICS_FILE: "/tmp/c",
      },
      { file: "/tmp/d" },
    ],
  ] as const)("selects cache diagnostics with %s", (_case, env, expected) => {
    expect(parseCacheDiagnosticsMode(Object.freeze(env))).toStrictEqual(expected);
  });
});
