import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  Marked,
  setCapabilityOverrides,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { assert, describe, expect, test } from "vitest";
import { createMermaidMarkdownTransformer } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js";
import { theme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { ANNOTATED, fenced, FITTING, HORIZONTAL, UNSUPPORTED, WIDE } from "./fixtures/diagrams";
import { codeRows, host } from "./host";

const DISPLAY = { availableWidth: 56, messageType: "assistant", isStreaming: false } as const;
const WARNING = "Mermaid diagram not rendered:";
const mermaid = createMermaidMarkdownTransformer({ getMode: () => "final", theme });
const lexer = new Marked();

async function transform(hasUI = true, mode: "final" | "off" = "final") {
  initTheme("dark");
  const runner = await host(hasUI, [], { markdown: { mermaid: mode } });

  return (markdown: string, context: MarkdownTransformContext = DISPLAY) => {
    let output = markdown;

    for (const transformer of runner.getMarkdownTransformers()) {
      output = transformer(output, context);
    }

    return output;
  };
}

describe("diagram display", () => {
  test("rescues a real Pi width warning by laying out LR as TD", async () => {
    const rescue = await transform();
    const rejected = mermaid(fenced(HORIZONTAL), DISPLAY);
    expect(rejected).toContain(`${WARNING} needs 70 columns, 56 available`);
    expect(rescue(rejected, { ...DISPLAY, availableWidth: 55 })).toBe(rejected);

    expect(rescue(rejected)).toBe(mermaid(fenced(HORIZONTAL.replace("LR", "TD")), DISPLAY));
  });

  test("rescues Pi's warning for both accessibility lines and a description block", async () => {
    const rescue = await transform();
    const rejected = mermaid(fenced(ANNOTATED), DISPLAY);
    expect(rejected).toContain(WARNING);

    expect(rescue(rejected)).toBe(mermaid(fenced(FITTING), DISPLAY));
  });

  test("keeps the real Pi warning when the revised diagram is still too wide", async () => {
    const rescue = await transform();
    const rejected = mermaid(fenced(WIDE), DISPLAY);
    expect(rejected).toContain(`${WARNING} needs 74 columns, 56 available`);

    expect(rescue(rejected)).toBe(rejected);
  });

  test("keeps the real Pi warning when rewriting does not eliminate parser warnings", async () => {
    const rescue = await transform();
    const rejected = mermaid(
      fenced(`${FITTING}\naccTitle: Drop this\nthis is not a link`),
      DISPLAY,
    );
    expect(rejected).toContain(WARNING);

    expect(rescue(rejected)).toBe(rejected);
  });

  test("passes through Pi's already-rendered diagram", async () => {
    const rescue = await transform();
    const rendered = mermaid(fenced(FITTING), DISPLAY);
    expect(rendered).not.toContain("```mermaid");

    expect(rescue(rendered)).toBe(rendered);
  });

  test("respects Pi's off output without synthesizing a warning or art", async () => {
    const rescue = await transform(true, "off");
    const off = createMermaidMarkdownTransformer({ getMode: () => "off", theme });
    const source = fenced(ANNOTATED);
    const authoredWarning = mermaid(source, DISPLAY);
    expect(off(source, DISPLAY)).toBe(source);
    expect(off(authoredWarning, DISPLAY)).toBe(authoredWarning);

    expect(rescue(off(source, DISPLAY))).toBe(source);
    expect(rescue(off(authoredWarning, DISPLAY))).toBe(authoredWarning);
  });

  test("leaves unsupported Mermaid blocks that Pi returns without warnings alone", async () => {
    const rescue = await transform();
    const source = fenced(UNSUPPORTED);
    expect(mermaid(source, DISPLAY)).toBe(source);

    expect(rescue(mermaid(source, DISPLAY))).toBe(source);
  });

  test("does not rewrite source in streaming mode, even with an adjacent warning line", async () => {
    const rescue = await transform();
    const context = { ...DISPLAY, isStreaming: true };
    expect(mermaid(fenced(HORIZONTAL), context)).toBe(fenced(HORIZONTAL));
    const rejected = mermaid(fenced(HORIZONTAL), DISPLAY);

    expect(rescue(rejected, context)).toBe(rejected);
  });

  test("leaves nested Mermaid and a nonadjacent warning lookalike unchanged", async () => {
    const rescue = await transform();
    const rejected = mermaid(fenced(ANNOTATED), DISPLAY);
    const warning = rejected.split("\n").find((line) => line.includes(WARNING));
    assert(warning !== undefined);
    const nested = rejected
      .slice(0, -1)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    const separated = `${fenced(ANNOTATED)}\n\nA separate paragraph\n\n${warning}\n`;

    expect(rescue(nested)).toBe(nested);
    expect(rescue(separated)).toBe(separated);
  });

  test("preserves surrounding Markdown and other fences byte for byte when rescuing two blocks", async () => {
    const rescue = await transform();
    const before = "**Before**  \nnext line\n\n";
    const between = "\n\n~~~text extra\n  keep this\t\n~~~\n\n";
    const after = `\n\n${fenced(UNSUPPORTED)}\n\n> After  \n> next line"\n`;
    const rejected = mermaid(
      `${before}${fenced(HORIZONTAL)}${between}${fenced(ANNOTATED)}${after}`,
      DISPLAY,
    );
    const art1 = mermaid(fenced(HORIZONTAL.replace("LR", "TD")), DISPLAY);
    const art2 = mermaid(fenced(FITTING), DISPLAY);
    expect(rejected.split(WARNING)).toHaveLength(3);

    expect(rescue(rejected)).toBe(`${before}${art1}${between}${art2}${after}`);
  });

  test("removes Pi's warning line alone when it shares a paragraph with prose", async () => {
    const rescue = await transform();
    const rejected = mermaid(`Keep **before**\n${fenced(ANNOTATED)}\n_keep after_`, DISPLAY);
    const art = mermaid(fenced(FITTING), DISPLAY);
    const paragraph = lexer.lexer(rejected).find(({ raw }) => raw.includes(WARNING));
    expect(paragraph?.raw).toContain("_keep after_");

    expect(rescue(rejected)).toBe(`Keep **before**\n\n${art}\n_keep after_`);
  });

  test.each([
    "`Mermaid diagram not rendered: written by the author`  \n_keep me_",
    "`Mermaid diagram not rendered: needs 70 columns, 56 available`  \n===\n_keep me_",
  ])(
    "preserves authored text after an earlier transformer removed Pi's warning: %j",
    async (authored) => {
      const rescue = await transform();
      const rejected = mermaid(`${fenced(HORIZONTAL)}\n${authored}`, DISPLAY);
      expect(rejected.split(WARNING)).toHaveLength(3);
      const withoutPiWarning = rejected.replace(/^.*needs 70 columns, 56 available.*\n/mu, "");
      expect(withoutPiWarning).toContain(authored);
      expect(withoutPiWarning.split(WARNING)).toHaveLength(2);

      expect(rescue(withoutPiWarning)).toBe(withoutPiWarning);
    },
  );

  test.each(["  and more text\n", "   "])(
    "preserves a diagnostic with a non-Pi ending: %j",
    async (ending) => {
      const rescue = await transform();
      const warned = mermaid(fenced(HORIZONTAL), DISPLAY);
      const changed = warned.trimEnd() + ending;
      expect(changed).toContain(WARNING);

      expect(rescue(changed)).toBe(changed);
    },
  );

  test("rescues a real warning without consuming a following rule or authored prose", async () => {
    const rescue = await transform(false);
    const plain = createMermaidMarkdownTransformer({ getMode: () => "final" });
    const after = "---\n_keep **this**_";
    const rejected = plain(`${fenced(ANNOTATED)}\n${after}`, DISPLAY);
    expect(rejected).toContain(WARNING);
    const rows = [" ┌───┐", " │ A │", " └─┬─┘", "   │", "   ▼", " ┌───┐", " │ B │", " └───┘"];

    expect(rescue(rejected)).toBe(`${rows.map((line) => `\`${line}\``).join("  \n")}\n\n${after}`);
  });

  test("rescues CRLF input without normalizing unrelated lines", async () => {
    const rescue = await transform(false);
    const plain = createMermaidMarkdownTransformer({ getMode: () => "final" });
    const rejected = plain(`Before\n\n${fenced(ANNOTATED)}\n\nAfter`, DISPLAY).replaceAll(
      "\n",
      "\r\n",
    );

    expect(rescue(rejected)).toBe(`Before\r\n\r\n${plain(fenced(FITTING), DISPLAY)}\r\n\r\nAfter`);
  });

  test.each(["user", "summary"] as const)(
    "rescues the registered Markdown surface: %s",
    async (messageType) => {
      const rescue = await transform();
      const warned = mermaid(fenced(ANNOTATED), DISPLAY);

      expect(rescue(warned, { ...DISPLAY, messageType })).toBe(mermaid(fenced(FITTING), DISPLAY));
    },
  );

  test.each(["assistant-thinking", "custom", "changelog"] as const)(
    "leaves the unregistered Markdown surface alone: %s",
    async (messageType) => {
      const rescue = await transform();
      const warned = mermaid(fenced(ANNOTATED), DISPLAY);

      expect(rescue(warned, { ...DISPLAY, messageType })).toBe(warned);
    },
  );

  test("matches Pi's code-span and theme output, including OSC 8 links, after a theme change", async () => {
    const rescue = await transform();
    const prior = getCapabilities().hyperlinks;
    const source =
      '---\ntitle: Graph\n---\n%% orientation\ngraph RL\nsubgraph group\n  direction LR\n  A["plain ` tick"] --> B["two `` ticks"]\nend\nclick A "https://example.com"';
    const candidate = fenced(source.replace("graph RL", "graph TD"));
    const rejected = mermaid(fenced(`${source}\naccDescr {Inline description}`), DISPLAY);
    expect(rejected).toContain(WARNING);

    try {
      setCapabilityOverrides({ hyperlinks: false });
      const dark = rescue(rejected);
      expect(dark).toBe(mermaid(candidate, DISPLAY));
      expect(dark).not.toContain("https://example.com");
      initTheme("light");
      setCapabilityOverrides({ hyperlinks: true });
      const light = rescue(rejected);
      expect(light).toContain("https://example.com");
      expect(light).toBe(mermaid(candidate, DISPLAY));
      expect(light).not.toBe(dark);
    } finally {
      setCapabilityOverrides({ hyperlinks: prior });
    }
  });

  test("accepts art exactly as wide as the available terminal columns", async () => {
    const rescue = await transform(false);
    const plain = createMermaidMarkdownTransformer({ getMode: () => "final" });
    const context = { ...DISPLAY, availableWidth: 6 };
    const art = plain(fenced(FITTING), context);
    expect(Math.max(...codeRows(art).map((row) => visibleWidth(row)))).toBe(6);

    expect(rescue(plain(fenced(ANNOTATED), context), context)).toBe(art);
  });
  test("preserves an authored warning after source Pi cannot parse", async () => {
    const rescue = await transform();
    const source =
      `${fenced(`accTitle: Draft\n${FITTING}`)}\n` +
      "`Mermaid diagram not rendered: written by user`  \nKeep me";
    const upstream = mermaid(source, DISPLAY);
    expect(upstream).toBe(source);
    expect(rescue(upstream)).toBe(upstream);
  });

  test("preserves a class-tagged node named accTitle", async () => {
    const rescue = await transform();
    const keep = "flowchart TD\naccTitle:::hot --> B\nB --> C";
    const source = keep.replace("TD", "TD\naccDescr: description");
    const rejected = mermaid(fenced(source), DISPLAY);
    const expected = mermaid(fenced(keep), DISPLAY);
    expect(rejected).toContain(WARNING);
    expect(expected).not.toContain(WARNING);
    expect(rescue(rejected)).toBe(expected);
  });

  test("rejects art whose tabbed title exceeds its reported width", async () => {
    const rescue = await transform(false);
    const plain = createMermaidMarkdownTransformer({ getMode: () => "final" });
    const context = { ...DISPLAY, availableWidth: 6 };
    const title = "---\ntitle: A\tBCDE\n---\n";
    const rejected = plain(fenced(title + ANNOTATED), context);
    const candidate = plain(fenced(title + FITTING), context);
    expect(rejected).toContain(WARNING);
    expect(candidate).not.toContain(WARNING);
    expect(codeRows(candidate).some((row) => visibleWidth(row) > 6)).toBe(true);
    expect(rescue(rejected, context)).toBe(rejected);
  });
});
