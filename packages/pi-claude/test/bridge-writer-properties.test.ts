import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, composite, integers, just, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { createAgentSdkStream } from "../bridge";
import type { BridgeEvent, TokenUsage } from "../bridge";
import { SdkResultError } from "../sdk/errors";
import { contextFixture, drain, sonnet } from "./fixtures";

const settings = propertySettings(200);

const context = contextFixture({
  systemPrompt: "s",
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
});

const TERMINALS = [
  { type: "done", reason: "stop" },
  { type: "done", reason: "length" },
  { type: "tool_calls", calls: [{ id: "c1", name: "read", arguments: {} }] },
  {
    type: "failed",
    error: new SdkResultError({ terminalReason: undefined, category: "cancelled" }),
  },
] as const satisfies ReadonlyArray<BridgeEvent>;

type Terminal = (typeof TERMINALS)[number];

function tokens(tc: TestCase): number {
  return tc.draw(
    oneOf(
      just(0),
      integers({ minValue: 0, maxValue: 50 }),
      integers({ minValue: 0, maxValue: 2_000_000 }),
    ),
  );
}

function drawUsage(tc: TestCase): TokenUsage {
  const cacheWrite = tokens(tc);
  const split = tc.draw(sampledFrom(["none", "all", "zero"] as const));
  const base = { input: tokens(tc), output: tokens(tc), cacheRead: tokens(tc), cacheWrite };

  return split === "none" ? base : { ...base, cacheWrite1h: split === "all" ? cacheWrite : 0 };
}

function drawEvent(tc: TestCase): BridgeEvent {
  const kind = tc.draw(sampledFrom(["text_delta", "thinking_delta", "usage"] as const));

  if (kind === "usage") {
    return { type: "usage", usage: drawUsage(tc) };
  }

  return { type: kind, text: tc.draw(sampledFrom(["a", "b", "", "ab"])) };
}

function deltas(events: ReadonlyArray<BridgeEvent>, kind: "text_delta" | "thinking_delta"): string {
  return events.flatMap((event) => (event.type === kind ? [event.text] : [])).join("");
}

function checkRun(
  before: ReadonlyArray<BridgeEvent>,
  terminal: Terminal,
  out: Awaited<ReturnType<typeof collect>>,
): void {
  const { events, message } = out;
  const ends = events.filter((event) => event.type === "done" || event.type === "error");
  assert.equal(ends.length, 1);
  assert.equal(events.at(-1), ends[0]);

  const text = message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");

  const thinking = message.content
    .flatMap((block) => (block.type === "thinking" ? [block.thinking] : []))
    .join("");

  assert.equal(text, deltas(before, "text_delta"));
  assert.equal(thinking, deltas(before, "thinking_delta"));
  assert.equal(message.stopReason === "toolUse", terminal.type === "tool_calls");
  const usages = before.flatMap((event) => (event.type === "usage" ? [event.usage] : []));
  const last = usages.at(-1);
  const expected = last ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  assert.equal(message.usage.input, expected.input);
  assert.equal(message.usage.output, expected.output);
  assert.equal(message.usage.cacheRead, expected.cacheRead);
  assert.equal(message.usage.cacheWrite, expected.cacheWrite);
  assert.equal(message.usage.cacheWrite1h, last?.cacheWrite1h);
  assert.equal(
    message.usage.totalTokens,
    expected.input + expected.output + expected.cacheRead + expected.cacheWrite,
  );
}

async function collect(events: ReadonlyArray<BridgeEvent>) {
  async function* run(): AsyncGenerator<BridgeEvent> {
    yield* events;
  }

  const stream = createAgentSdkStream({ model: sonnet, context, options: {}, run });
  const seen = await drain(stream);

  return { events: seen, message: await stream.result() };
}

function referenceRuns(events: ReadonlyArray<BridgeEvent>) {
  const runs: Array<{ kind: "text_delta" | "thinking_delta"; text: string }> = [];
  for (const event of events) {
    if (event.type === "text_delta" || event.type === "thinking_delta") {
      const previous = runs.at(-1);
      if (previous?.kind === event.type) {
        previous.text += event.text;
      } else {
        runs.push({ kind: event.type, text: event.text });
      }
    }
  }
  return runs;
}

function checkChronology(
  before: ReadonlyArray<BridgeEvent>,
  terminal: Terminal,
  { events, message }: Awaited<ReturnType<typeof collect>>,
) {
  const runs = referenceRuns(before);
  const blocks = runs.map(({ kind, text }) =>
    kind === "text_delta" ? { type: "text", text } : { type: "thinking", thinking: text },
  );
  assert.deepEqual(message.content, [
    ...blocks,
    ...(terminal.type === "tool_calls"
      ? terminal.calls.map((call) => ({ type: "toolCall", ...call }))
      : []),
  ]);
  const ends = events.flatMap((event) =>
    event.type === "text_end" || event.type === "thinking_end"
      ? [{ type: event.type, index: event.contentIndex, content: event.content }]
      : [],
  );
  assert.deepEqual(
    ends,
    runs.map(({ kind, text }, index) => ({
      type: kind === "text_delta" ? "text_end" : "thinking_end",
      index,
      content: text,
    })),
  );
}

function terminalReason(terminal: Terminal) {
  if (terminal.type === "done") {
    return terminal.reason;
  }
  return terminal.type === "failed" ? "error" : "toolUse";
}

function checkTerminal(
  terminal: Terminal,
  { events, message }: Awaited<ReturnType<typeof collect>>,
) {
  const reason = terminalReason(terminal);
  assert.equal(message.stopReason, reason);
  assert.deepEqual(
    events.at(-1),
    reason === "error"
      ? { type: "error", reason, error: message }
      : { type: "done", reason, message },
  );
}

const bridgeReach = ["alternating", "stop", "length", "toolUse", "error"] as const;

function markChronology(
  before: ReadonlyArray<BridgeEvent>,
  hit: (label: (typeof bridgeReach)[number]) => void,
) {
  if (referenceRuns(before).length >= 3) {
    hit("alternating");
  }
}

describe("bridge writer properties", () => {
  test("one terminal event, deltas concatenate, stopReason and usage follow the last event", async () => {
    await reachRun(
      settings,
      ["alternating", "stop", "length", "toolUse", "error"],
      async (tc, hit) => {
        const before = tc.draw(arrays(composite(drawEvent), { maxSize: 8 }));
        assert.ok(before.length <= 8);
        const terminal = tc.draw(sampledFrom(TERMINALS));

        const after = Array.from({ length: tc.draw(integers({ minValue: 0, maxValue: 3 })) }, () =>
          drawEvent(tc),
        );

        const out = await collect([...before, terminal, ...after]);
        checkRun(before, terminal, out);
        checkChronology(before, terminal, out);
        checkTerminal(terminal, out);
        markChronology(before, hit);
        hit(terminalReason(terminal));
      },
    );
  });
});
