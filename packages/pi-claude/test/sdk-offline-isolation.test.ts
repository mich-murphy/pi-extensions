import { describe, expect, test } from "vitest";
import { runOfflineSdk } from "./offline-sdk-launcher";
import { expectCacheRequestLedger, skipUnlessSandboxed } from "./offline-sdk-property-support";
import { wireReportSchema } from "./offline-sdk-wire";

describe("host isolation on the Messages wire", () => {
  test.for([
    {
      label: "advertises only Pi tools without workspace instructions or settings",
      catalog: {},
      tools: ["mcp__pi__read"],
      mcpServers: [{ name: "pi", status: "connected" }],
    },
    {
      label: "omits the Pi MCP server and completes with no tools on an empty catalog",
      catalog: { emptyCatalog: true as const },
      tools: [],
      mcpServers: [],
    },
  ])("$label", { timeout: 20_000 }, async ({ catalog, tools, mcpServers }, context) => {
    skipUnlessSandboxed(context);
    const { ledger, ...result } = await runOfflineSdk(
      { kind: "isolation", ...catalog },
      wireReportSchema,
      16_000,
    );
    expectCacheRequestLedger(ledger, 1);
    expect(result).toStrictEqual({
      terminal: "done",
      stop: "stop",
      text: "sdk-wire-fixture-ok",
      tools,
      mcpServers,
      hostInstructions: false,
      hostSettings: false,
    });
  });
});
