import { describe, expect, test } from "vitest";
import { subscriptionEnvironment } from "../sdk/subscription-environment";

describe("subscription environment", () => {
  test("removes API and cloud-provider credentials from the subscription subprocess", () => {
    const environment = subscriptionEnvironment({
      PATH: "/bin",
      ANTHROPIC_API_KEY: "api-key",
      ANTHROPIC_AUTH_TOKEN: "auth-token",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
    });

    expect(environment.PATH).toBe("/bin");
    expect(environment.CLAUDE_AGENT_SDK_CLIENT_APP).toBe("pi-coding-agent-provider/0.1.0");
    expect(environment.ANTHROPIC_API_KEY).toBeUndefined();
    expect(environment.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(environment.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(environment.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(environment.CLAUDE_CODE_USE_FOUNDRY).toBeUndefined();
  });

  test("background-traffic pins also apply under the PI_CLAUDE_CLI_CACHE=1 escape hatch", () => {
    const environment = subscriptionEnvironment({ PI_CLAUDE_CLI_CACHE: "1" });
    expect(environment.DISABLE_ERROR_REPORTING).toBe("1");
    expect(environment.DISABLE_AUTOUPDATER).toBe("1");
    expect(environment.CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY).toBe("1");
    expect(environment.DISABLE_PROMPT_CACHING).toBeUndefined();
  });
});

describe("subscription environment hardening", () => {
  test.each([
    "mcp",

    "sdk-ts",
    "sdk-py",

    "local-agent",

    "remote_x",

    "x".repeat(65),
  ])("rejects entrypoint override %j", (value) => {
    expect(subscriptionEnvironment({ PI_CLAUDE_ENTRYPOINT: value }).CLAUDE_CODE_ENTRYPOINT).toBe(
      "pi-claude",
    );
  });
});
