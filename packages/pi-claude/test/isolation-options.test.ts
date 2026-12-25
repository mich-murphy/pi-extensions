import { describe, expect, test } from "vitest";
import { requestFixture, sonnet } from "./fixtures";
import { capturedParameters } from "./runner-fixture";

const collaborators = { claudeExecutable: "/usr/bin/claude" };

describe("options handed to the Agent SDK", () => {
  test("denies every tool outside the Pi MCP server instead of prompting", async () => {
    const { options } = await capturedParameters(requestFixture(), sonnet, {}, collaborators);

    expect(options?.permissionMode).toBe("dontAsk");
    expect(options?.allowedTools).toStrictEqual(["mcp__pi__*"]);
  });

  test("makes both deferral hooks fail closed", async () => {
    const { options } = await capturedParameters(requestFixture(), sonnet, {}, collaborators);

    expect(options?.hooks?.PreToolUse?.map((matcher) => matcher.onFailure)).toStrictEqual([
      "block",
    ]);
    expect(options?.hooks?.PostToolBatch?.map((matcher) => matcher.onFailure)).toStrictEqual([
      "block",
    ]);
  });

  test("sends replayed text verbatim, without slash-command or @file expansion", async () => {
    const { options } = await capturedParameters(requestFixture(), sonnet, {}, collaborators);

    expect(options?.verbatimPrompts).toBe(true);
  });
});
