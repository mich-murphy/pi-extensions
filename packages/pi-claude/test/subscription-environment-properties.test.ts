import type { TestCase } from "@hegeldev/hegel";
import { arrays, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { subscriptionEnvironment } from "../sdk/subscription-environment";

const rejected = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_EFFORT_LEVEL",
  "MCP_TOOL_TIMEOUT",
  "CLAUDE_CODE_MAX_RETRIES",
  "CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES",
  "CLAUDE_CODE_RETRY_WATCHDOG",
  "CLAUDE_CODE_RETRY_WATCHDOG_SCOPE",
  "CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS",
  "CLAUDE_CODE_RETRY_WATCHDOG_MAX_USAGE_LIMIT_WAIT_MS",
  "CLAUDE_CODE_RETRY_WATCHDOG_USAGE_LIMIT_RECHECK_MS",
  "CLAUDE_CODE_OVERLOADED_RETRY_BASE_DELAY_MS",
  "CLAUDE_CODE_OVERLOADED_RETRY_MAX_DELAY_MS",
  "CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS",
];

const pinned = {
  CLAUDE_CODE_ENTRYPOINT: "pi-claude",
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

const background = [
  "DISABLE_ERROR_REPORTING",
  "DISABLE_AUTOUPDATER",
  "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY",
];
const beta = "extended-cache-ttl-2025-04-11";

function drawProjection(tc: TestCase) {
  const marker = tc.draw(text({ maxSize: 10 }), "synthetic environment value");
  const inherited = tc.draw(sampledFrom(["", "0", marker]), "explicit background value");
  const defaults = tc.draw(arrays(sampledFrom(background), { maxSize: 3 }), "defaulted pins");
  const attempted = tc.draw(sampledFrom([undefined, "", `synthetic:${marker}`]), "denied value");
  const suffix = tc.draw(text({ alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZ", minSize: 1, maxSize: 8 }));
  const preserved = {
    [`UNRELATED_${suffix}`]: marker,
    PATH: "/synthetic/bin",
    CLAUDE_CODE_OAUTH_TOKEN: "dummy-subscription-marker",
    CLAUDE_CONFIG_DIR: "/synthetic/config",
  };
  const explicit = Object.fromEntries(
    background.flatMap((key) => (defaults.includes(key) ? [] : [[key, inherited]])),
  );
  const source = {
    ...preserved,
    ...Object.fromEntries(rejected.map((key) => [key, attempted])),
    ...Object.fromEntries(Object.keys(pinned).map((key) => [key, `synthetic:${marker}`])),
    ...explicit,
  };
  const expected = {
    ...preserved,
    ...pinned,
    ...Object.fromEntries(background.map((key) => [key, "1"])),
    ...explicit,
    DISABLE_PROMPT_CACHING: "1",
    ANTHROPIC_BETAS: beta,
  };
  return { source, expected };
}

const reserved = [
  "cli",
  "mcp",
  "sdk-cli",
  "sdk-ts",
  "sdk-py",
  "claude-vscode",
  "claude-desktop",
  "claude-desktop-3p",
  "local-agent",
];
const initialAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789";

function drawLabels(tc: TestCase) {
  const initial = tc.draw(
    text({ alphabet: initialAlphabet, minSize: 1, maxSize: 1 }),
    "first character",
  );
  const alphabet = `${initialAlphabet}._-`;
  const body = tc.draw(text({ alphabet, maxSize: 16 }), "safe suffix");
  const tail = tc.draw(text({ alphabet, minSize: 62, maxSize: 62 }), "boundary suffix");
  const bad = tc.draw(sampledFrom(["A", "\0", "\n", " ", "é", "/"]), "forbidden character");
  const leader = tc.draw(sampledFrom([".", "_", "-"]), "leading punctuation");
  return {
    accepted: [initial, `p.${body}`, `p.${tail}`],
    rejected: [
      "",
      `p.${tail}0`,
      `${initial}${body}${bad}`,
      `${leader}${body}`,
      `claude-${body}`,
      `remote_${body}`,
      ...reserved,
    ],
  };
}

function projectedLabel(label: string) {
  return subscriptionEnvironment({
    PI_CLAUDE_ENTRYPOINT: label,
    CLAUDE_CODE_ENTRYPOINT: "other-client",
  }).CLAUDE_CODE_ENTRYPOINT;
}

const cacheModes = ["provider", "legacy escape", "modern escape", "modern masks legacy"] as const;
const cacheFlags = {
  provider: {},
  "legacy escape": { PI_CLAUDE_SDK_CLI_CACHE: "1" },
  "modern escape": { PI_CLAUDE_CLI_CACHE: "1", PI_CLAUDE_SDK_CLI_CACHE: "0" },
  "modern masks legacy": { PI_CLAUDE_CLI_CACHE: "0", PI_CLAUDE_SDK_CLI_CACHE: "1" },
};

function cacheCases(
  tc: TestCase,
  flags: (typeof cacheFlags)[keyof typeof cacheFlags],
  escape: boolean,
) {
  const other = ["fixture-a", "fixture-b", "fixture-c"];
  const token = tc.draw(sampledFrom(other), "repeated non-cache beta");
  const extras = tc.draw(arrays(sampledFrom(other), { maxSize: 6 }), "other beta ordering");
  const gap = tc.draw(sampledFrom(["", "  ", "\t"]), "surrounding whitespace");
  const disable = tc.draw(sampledFrom([undefined, "", "0", "1"]), "CLI cache disable");
  const optOut = tc.draw(sampledFrom([undefined, "0", "1"]), "experimental betas opt-out");
  const samples = [undefined, [token, "", ...extras, token], [beta, ...extras, token, "", beta]];
  return samples.map((tokens) => {
    const inherited = tokens?.map((value) => `${gap}${value}${gap}`).join(",");
    const ordered = (tokens ?? []).filter(
      (value, index, values) => value !== "" && values.indexOf(value) === index,
    );
    const provider = ordered.includes(beta) ? ordered : [...ordered, beta];
    const source = {
      ...flags,
      ANTHROPIC_BETAS: inherited,
      DISABLE_PROMPT_CACHING: disable,
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: optOut,
      FORCE_PROMPT_CACHING_5M: "1",
      ENABLE_PROMPT_CACHING_1H: "0",
    };
    tc.note(JSON.stringify(source));
    const result = subscriptionEnvironment(source);
    const expected = {
      ANTHROPIC_BETAS: escape ? inherited : provider.join(","),
      DISABLE_PROMPT_CACHING: escape ? disable : "1",
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: optOut,
      FORCE_PROMPT_CACHING_5M: "1",
      ENABLE_PROMPT_CACHING_1H: "0",
    };
    return { result, expected };
  });
}

const cliCacheModes = new Set(["legacy escape", "modern escape"]);

describe("subscription environment properties", () => {
  test("projects subscription variables without mutating the caller's environment", () => {
    assertHegel(propertySettings(85), (tc) => {
      const { source, expected } = drawProjection(tc);
      tc.note(JSON.stringify(source));
      expect(subscriptionEnvironment(Object.freeze(source))).toStrictEqual(expected);
    });
  });

  test("accepts only honest client labels at the alphabet and length boundaries", () => {
    assertHegel(propertySettings(40), (tc) => {
      const labels = drawLabels(tc);
      tc.note(JSON.stringify(labels));
      expect(labels.accepted.map(projectedLabel)).toStrictEqual(labels.accepted);
      expect(labels.rejected.map(projectedLabel)).toStrictEqual(
        labels.rejected.map(() => "pi-claude"),
      );
    });
  });

  test("keeps distinct beta order and preserves CLI caching under the effective escape switch", async () => {
    await reachRun(propertySettings(45), cacheModes, (tc, hit) => {
      const mode = tc.draw(sampledFrom(cacheModes), "cache flag precedence");
      for (const { result, expected } of cacheCases(
        tc,
        cacheFlags[mode],
        cliCacheModes.has(mode),
      )) {
        expect(result).toMatchObject(expected);
      }
      hit(mode);
    });
  });
});
