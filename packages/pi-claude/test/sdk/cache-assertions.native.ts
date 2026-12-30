import { assert, expect } from "vitest";
import { expectBudget, expectPromptTotals, only, rawResult, terminal } from "./assertions.native";
import { cacheTurns } from "./cache-cases.native";
import type { ScenarioReport, TurnReport } from "./probe.native";
import type { Wire } from "./transport.native";

function frame(wire: Wire) {
  return wire.messages.flatMap(({ role, content }, message) => {
    const blocks =
      typeof content === "string"
        ? [{ type: "text", text: content, cache_control: undefined }]
        : content;
    return blocks.map((block) => ({ role, message, block }));
  });
}

function unmark<T extends { cache_control?: unknown }>({ cache_control: _mark, ...block }: T) {
  return block;
}

function prefix(wire: Wire, boundary: number) {
  return frame(wire)
    .slice(0, boundary + 1)
    .map(({ role, message, block }) => ({ role, message, block: unmark(block) }));
}

function expectWire(turn: TurnReport, indices: ReadonlyArray<number>, groups: number) {
  const wire = only(turn.wire);
  const frames = frame(wire);
  const start = frames.findIndex(
    ({ block }) => block.text?.startsWith("Pi working instructions:") === true,
  );
  expect(start).toBeGreaterThanOrEqual(0);
  assert(turn.prompt !== undefined);
  const planned = turn.prompt.promptBlocks.map(({ text }) => ({ type: "text", text }));
  expect(planned.at(-1)).toStrictEqual({
    type: "text",
    text: "Continue from the final conversation entry above.",
  });
  const blocks = frames.slice(start, start + planned.length).map(({ block }) => unmark(block));
  expect(blocks).toStrictEqual(planned);
  const resultGroups = frames
    .slice(start, start + planned.length)
    .map(({ block }) => block)
    .filter(({ text }) => text?.startsWith("<results>") === true);
  expect(resultGroups.map(({ text }) => text?.match(/<result /gu)?.length)).toStrictEqual(
    Array.from({ length: groups }, () => 25),
  );
  expect(turn.prompt.cacheBreakpoints).toStrictEqual(indices);
  const marks = frames.flatMap(({ block }, index) =>
    block.cache_control === undefined ? [] : [{ index, value: block.cache_control }],
  );
  const absolute = indices.map((index) => start + index);
  expect(marks).toStrictEqual(absolute.map((index) => ({ index, value: { type: "ephemeral" } })));
  const system = Array.isArray(wire.system) ? wire.system : [];
  expect(
    [...system, ...(wire.tools ?? [])].filter((block) => block.cache_control !== undefined),
  ).toStrictEqual([]);
  return { wire, absolute, start };
}

export function expectCache(report: ScenarioReport, extra: number, base: number) {
  expectBudget(report, 7, true);
  const shift = 2 * extra;
  const marks = [
    [0, 1],
    [0, 1, 3],
    [0, 3, 5],
    [0, 1],
    [0, 3 + shift, 23 + shift, 25 + shift],
    [0, 5 + shift, 25 + shift, 28 + shift],
    [0, 8 + shift, 28 + shift, 31 + shift],
  ];
  const rows = report.turns.map((turn, i) => {
    const step = i + 1;
    const input = base + step;
    const cacheRead = 181 + step;
    const cacheWrite = 43 + step;
    const output = 19 + step;
    const usage = turn.events.findLast((event) => event.type === "usage");
    expect(usage).toMatchObject({ type: "usage", usage: { input, cacheRead, cacheWrite, output } });
    expect(terminal(turn)).toStrictEqual({ type: "done", reason: "stop" });
    expect(rawResult(turn)).toMatchObject({
      num_turns: 1,
      is_error: false,
      stop_reason: "end_turn",
    });
    expectPromptTotals(turn, input + cacheRead + cacheWrite);
    const [label, count] = cacheTurns[i] ?? [];
    return expectWire(turn, marks[i] ?? [], label === "fanout" ? (count ?? 1) - 1 : 0);
  });
  for (const [a, b, fresh] of [
    [0, 1, false],
    [1, 2, false],
    [4, 5, false],
    [5, 6, false],
    [0, 3, true],
  ] as const) {
    const previous = rows[a];
    const next = rows[b];
    assert(previous !== undefined && next !== undefined);
    const boundary = fresh ? previous.start : previous.absolute.at(-1);
    assert(boundary !== undefined);
    expect(next.wire.tools).toStrictEqual(previous.wire.tools);
    expect(next.wire.system).toStrictEqual(previous.wire.system);
    expect(prefix(next.wire, boundary)).toStrictEqual(prefix(previous.wire, boundary));
    expect(next.absolute).toContain(boundary);
    if (!fresh) {
      expect(next.absolute.at(-1)).toBeGreaterThan(boundary);
    }
  }
}
