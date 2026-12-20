import assert from "node:assert/strict";
import type { BoundaryContextPreview } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { createMermaidMarkdownTransformer } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { scriptedTurn } from "../../../test-support/scripted-turn";
import { host } from "./host";

const piMermaid = createMermaidMarkdownTransformer({ getMode: () => "final" });
const model = { api: "offline", provider: "offline", id: "scripted" };
const PHONE = { availableWidth: 56, messageType: "assistant", isStreaming: false } as const;
const ACCESSIBILITY = {
  none: (header: string) => [header],
  first: (header: string) => ["accTitle: Draft", header],
  after: (header: string) => [header, "accTitle: Draft", "accDescr: Text"],
} as const;

function mermaid(
  direction: string,
  shape: "chain" | "fan",
  count: number,
  length: number,
  acc: keyof typeof ACCESSIBILITY,
): string {
  const edges = Array.from({ length: count }, (_, index) => {
    const from = shape === "chain" ? index : 0;

    return `N${from} --> N${index + 1}["${"w".repeat(length)} ${index}"]`;
  });

  return `\`\`\`mermaid\n${[...ACCESSIBILITY[acc](`flowchart ${direction}`), ...edges].join("\n")}\n\`\`\``;
}

function shown(markdown: string, transformers: ReadonlyArray<typeof piMermaid>): string {
  let text = piMermaid(markdown, PHONE);

  for (const transformer of transformers) {
    text = transformer(text, PHONE);
  }

  return text;
}

function drawnLabel(undrawn: boolean): "undrawn true" | "undrawn false" {
  return undrawn ? "undrawn true" : "undrawn false";
}

describe("display and settle agreement", () => {
  test(
    "a reply is sent back exactly when Pi with pi-diagrams leaves its diagram undrawn at 56 columns",
    { timeout: propertyTimeout(60_000, 100) },
    async () => {
      initTheme("dark");
      const runner = await host(true);
      const transformers = runner.getMarkdownTransformers();
      await reachRun(
        propertySettings(100),
        ["undrawn true", "undrawn false", "acc none", "acc first", "acc after"],
        async (tc, hit) => {
          const acc = tc.draw(sampledFrom(["none", "first", "after"] as const));
          const markdown = mermaid(
            tc.draw(sampledFrom(["TD", "LR", "RL"])),
            tc.draw(sampledFrom(["chain", "fan"] as const)),
            tc.draw(integers({ minValue: 1, maxValue: 8 })),
            tc.draw(integers({ minValue: 1, maxValue: 24 })),
            acc,
          );
          const undrawn = shown(markdown, transformers).includes("```mermaid");
          hit(`acc ${acc}`);
          hit(drawnLabel(undrawn));
          await runner.emitBeforeAgentStart(
            { messageType: "user", prompt: "Draw it" },
            { cwd: process.cwd() },
          );
          const assistant = [await scriptedTurn(model, [], markdown).result()];
          const result = await runner.emitBoundary(
            { type: "agent_before_settle", outcome: "completed" },
            (entries): BoundaryContextPreview => ({
              contextEntries: [],
              contextMessages: assistant,
              llmMessages: assistant,
              pendingMessages: [],
              canContinue: entries.some(({ type }) => type === "custom_message"),
            }),
          );
          assert.equal(result.continue, undrawn);
        },
      );
    },
  );
});
