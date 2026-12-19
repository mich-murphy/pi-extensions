import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { createMermaidMarkdownTransformer } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { codeRows, host } from "./host";

const piMermaid = createMermaidMarkdownTransformer({ getMode: () => "final" });
const WARNING = "Mermaid diagram not rendered:";

function drawInput(tc: TestCase) {
  const availableWidth = tc.draw(integers({ minValue: 30, maxValue: 120 }));
  const messageType = tc.draw(sampledFrom(["user", "assistant", "summary"] as const));
  const heading = tc.draw(sampledFrom(["graph", "flowchart"]));
  const direction = tc.draw(sampledFrom(["TD", "TB", "LR", "RL", "BT"]));
  const shape = tc.draw(sampledFrom(["chain", "fan"]));
  const accented = tc.draw(booleans());
  const glyph = tc.draw(sampledFrom(["go", "縦", "cafe\u0301", "😊", "`tick`"]));
  const count = tc.draw(integers({ minValue: 1, maxValue: 16 }));
  const length = tc.draw(integers({ minValue: 1, maxValue: 16 }));
  const label = glyph.repeat(length);
  const fence = tc.draw(sampledFrom(["```mermaid", "~~~~ MeRmAiD title"]));
  const close = fence.startsWith("`") ? "```" : "~~~~";
  const header = `${heading} ${direction}`;
  const edges = Array.from({ length: count }, (_, index) => {
    const from = shape === "chain" ? index : 0;

    return `N${from} --> N${index + 1}["${label} ${index}"]`;
  }).join("\n");
  const annotations = accented ? "accTitle: Heading\naccDescr {\n  Text\n}\n" : "";
  const block = (declaration: string, extras: string) =>
    `${fence}\n${declaration}\n${extras}${edges}\n${close}`;
  const reference = block(
    `${heading} ${direction === "LR" || direction === "RL" ? "TD" : direction}`,
    "",
  );

  return {
    block: block(header, annotations),
    context: { messageType, availableWidth, isStreaming: false },
    reference,
    lead: `*Before ${glyph}*\n\n~~~txt\nValue ${length}\t\n~~~\n\n`,
    trail: `\n\n> After ${count}  \n> ${glyph}\n`,
  };
}

function referenceResult(upstream: string, expected: string, width: number): string {
  const rows = codeRows(expected);
  const fits =
    rows.length > 0 &&
    !expected.includes(WARNING) &&
    rows.every((line) => visibleWidth(line) <= width);

  return upstream.includes(WARNING) && fits ? expected : upstream;
}

function artRows(upstream: string, rescued: string): Array<string> {
  return upstream === rescued ? [] : codeRows(rescued);
}

function withSurroundings(
  upstream: string,
  standalone: string,
  rescued: string,
  lead: string,
  trail: string,
): string {
  return standalone === rescued ? upstream : `${lead}${rescued}${trail}`;
}

describe("diagram display properties", () => {
  test("rescued flowcharts stay within the available visible columns", async () => {
    const runner = await host();
    const [rescue] = runner.getMarkdownTransformers();
    assert(rescue !== undefined);
    assertHegel(propertySettings(), (tc) => {
      const { block, context, reference } = drawInput(tc);
      const upstream = piMermaid(block, context);
      const rescued = rescue(upstream, context);
      const expected = piMermaid(reference, context);
      assert.equal(rescued, referenceResult(upstream, expected, context.availableWidth));

      for (const row of artRows(upstream, rescued)) {
        assert.ok(visibleWidth(row) <= context.availableWidth);
      }
    });
  });

  test("rescuing generated Mermaid preserves non-Mermaid Markdown exactly", async () => {
    const runner = await host();
    const [rescue] = runner.getMarkdownTransformers();
    assert(rescue !== undefined);
    assertHegel(propertySettings(), (tc) => {
      const { block, context, lead, trail } = drawInput(tc);
      const upstream = piMermaid(`${lead}${block}${trail}`, context);
      const standalone = piMermaid(block, context);
      const rescued = rescue(upstream, context);
      const standaloneResult = rescue(standalone, context);

      assert.equal(rescued, withSurroundings(upstream, standalone, standaloneResult, lead, trail));
    });
  });
});
