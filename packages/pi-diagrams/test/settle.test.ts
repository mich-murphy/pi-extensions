import type {
  AgentActivityOutcome,
  BoundaryContextPreview,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { createMermaidMarkdownTransformer } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/mermaid.js";
import { scriptedTurn } from "../../../test-support/scripted-turn";
import { ANNOTATED, fenced, FITTING, HORIZONTAL, UNSUPPORTED, WIDE } from "./fixtures/diagrams";
import { host } from "./host";

const model = { api: "offline", provider: "offline", id: "scripted" };

async function settle(
  runner: Awaited<ReturnType<typeof host>>,
  text: string,
  outcome: AgentActivityOutcome = "completed",
  previous: Array<string> = [],
) {
  const assistant = await Promise.all(
    [...previous, text].map(async (part) => scriptedTurn(model, [], part).result()),
  );

  return runner.emitBoundary(
    { type: "agent_before_settle", outcome },
    (entries): BoundaryContextPreview => ({
      contextEntries: [],
      contextMessages: assistant,
      llmMessages: assistant,
      pendingMessages: [],
      canContinue: entries.some(({ type }) => type === "custom_message"),
    }),
  );
}

const earlierDraft = { type: "custom", customType: "earlier-extension", data: 17 } as const;
const earlier: ExtensionFactory = (pi) => {
  pi.on("agent_before_settle", () => ({ entries: [earlierDraft] }));
};

describe("diagram settle check", () => {
  test("appends one displayed nudge naming each failing block without discarding earlier drafts", async () => {
    const runner = await host(true, [earlier]);
    const result = await settle(
      runner,
      [FITTING, WIDE, UNSUPPORTED, `${FITTING}\nnot a link`]
        .map((source) => fenced(source))
        .join("\n\n"),
    );
    expect(result.continue).toBe(true);
    expect(result.entries).toStrictEqual([
      earlierDraft,
      {
        type: "custom_message",
        customType: "pi-diagrams",
        display: true,
        content: [
          "Redraw these Mermaid diagrams to fit 56 columns or replace them with a list or table. Do not repeat the rest of the reply.",
          "",
          "- Diagram 2 (flowchart TB): needs 74 columns",
          "- Diagram 3 (gantt): not supported or could not be parsed",
          '- Diagram 4 (flowchart TD): dropped, expected a link: "a link"',
        ].join("\n"),
      },
    ]);
  });

  test("does not nudge a fitting final reply, including diagrams rescued by rewriting", async () => {
    const runner = await host(true);
    const result = await settle(
      runner,
      [FITTING, HORIZONTAL, ANNOTATED].map((source) => fenced(source)).join("\n\n"),
      "completed",
      [fenced(WIDE)],
    );
    expect(result.continue).toBe(false);
    expect(result.entries).toStrictEqual([]);
  });

  test.each(["aborted", "error"] as const)(
    "leaves earlier boundary proposals alone when %s",
    async (outcome) => {
      const runner = await host(true, [earlier]);
      const result = await settle(runner, fenced(WIDE), outcome);
      expect(result.continue).toBe(false);
      expect(result.entries).toStrictEqual([earlierDraft]);
    },
  );

  test("does not nudge without a UI", async () => {
    const runner = await host();
    const result = await settle(runner, fenced(WIDE));
    expect(result.continue).toBe(false);
    expect(result.entries).toStrictEqual([]);
  });

  test("does not nudge twice across low-level starts, but does for a new prompt", async () => {
    const runner = await host(true);
    await runner.emit({ type: "agent_start" });
    const bad = fenced(WIDE);
    const first = await settle(runner, bad);
    expect(first.continue).toBe(true);
    await runner.emit({ type: "agent_start" });
    const second = await settle(runner, bad);
    expect(second.continue).toBe(false);
    expect(second.entries).toStrictEqual([]);
    await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "Another prompt" },
      { cwd: process.cwd() },
    );
    const next = await settle(runner, bad);
    expect(next.continue).toBe(true);
  });

  test("an automatic retry does not rearm a spent diagram nudge", async () => {
    const runner = await host(true);
    const bad = fenced(WIDE);
    const first = await settle(runner, bad);
    expect(first.continue).toBe(true);
    const failed = await settle(runner, "", "error");
    expect(failed.continue).toBe(false);
    await runner.emitBeforeAgentStart(
      {
        messageType: "custom",
        message: {
          role: "custom",
          customType: "retry",
          content: "Retried after a transient provider error (attempt 1)",
          display: true,
          timestamp: 0,
        },
      },
      { cwd: process.cwd() },
    );
    const resumed = await settle(runner, bad);
    expect(resumed.continue).toBe(false);
    expect(resumed.entries).toStrictEqual([]);
  });

  test("does not nudge a horizontal fan-out Pi already renders", async () => {
    const runner = await host(true);
    const source = fenced(WIDE.replace("TB", "LR"));
    const piMermaid = createMermaidMarkdownTransformer({ getMode: () => "final" });
    const rendered = piMermaid(source, {
      availableWidth: 56,
      messageType: "assistant",
      isStreaming: false,
    });
    expect(rendered).not.toContain("```mermaid");
    expect(rendered).not.toContain("Mermaid diagram not rendered:");
    const result = await settle(runner, source);
    expect(result.continue).toBe(false);
    expect(result.entries).toStrictEqual([]);
  });
  test("nudges a diagram Pi cannot parse even when removing its accessibility lines would fix it", async () => {
    const runner = await host(true);
    const result = await settle(runner, fenced(`accTitle: Draft\n${HORIZONTAL}`));
    expect(result.continue).toBe(true);
  });
});
