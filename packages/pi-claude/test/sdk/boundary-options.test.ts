import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { buildAgentRequest } from "../../agent-request";
import { contextFixture, modelFixture, requestFixture, sonnet } from "../fixtures";
import { capturedParameters } from "../runner-fixture";

function serverNames(servers?: object) {
  return Object.keys(servers ?? {});
}

const read = {
  name: "read",
  description: "Read fixture",
  parameters: Type.Object({ path: Type.String() }),
};

describe("SDK options from Pi's current transcript", () => {
  test.each([
    ["declared read", [read], ["pi"], ["mcp__pi__*"]],
    ["no declarations", [], [], undefined],
  ] as const)(
    "only installs the Pi MCP server and wildcard for a catalog with %s",
    async (_label, tools, servers, allowedTools) => {
      const request = buildAgentRequest(
        contextFixture({ messages: [{ role: "user", content: "request" }], tools: [...tools] }),
      );
      const { options } = await capturedParameters(request);
      assert(options);
      expect(request.tools).toStrictEqual(tools);
      expect(serverNames(options.mcpServers)).toStrictEqual(servers);
      expect(options.allowedTools).toStrictEqual(allowedTools);
    },
  );

  test("uses the medium default manual budget for the dated Haiku selector", async () => {
    const model = {
      ...modelFixture({ id: "claude-haiku-4-5-20251001", reasoning: true }),
      maxTokens: 32_000,
    };
    const { options } = await capturedParameters(requestFixture(), model, { reasoning: "medium" });
    expect(options?.thinking).toStrictEqual({ type: "enabled", budgetTokens: 8192 });
    expect(options?.effort).toBeUndefined();
  });

  test("keeps the Pi session ID without requesting a resume", async () => {
    const sessionId = "01a29c4f-0994-74a7-8ad9-9a4555163b36";
    const { options } = await capturedParameters(requestFixture(), sonnet, { sessionId });
    expect(options?.sessionId).toBe(sessionId);
    expect(options?.resume).toBeUndefined();
    expect(options?.continue).toBeUndefined();
  });
});
