import { assert, expect } from "vitest";
import type { ScenarioReport, TurnReport } from "./probe.native";
import type { LedgerRow } from "./transport.native";

export function post(query: number): LedgerRow {
  return {
    query,
    method: "post",
    route: "messages",
    auth: "dummy",
    size: "bounded",
    outcome: "accepted",
  };
}

export function hello(query: number): LedgerRow {
  return {
    query,
    method: "head",
    route: "hello",
    auth: "absent",
    size: "bounded",
    outcome: "warmup",
  };
}

export function expectBudget(report: ScenarioReport, count: number, warmup = false) {
  expect(report.turns).toHaveLength(count);
  expect(report.ledger).toHaveLength(report.attempts);
  const ids = Array.from({ length: count }, (_, index) => index + 1);
  const permitted = warmup ? report.ledger.filter((row) => row.outcome === "warmup") : [];
  expect(permitted).toStrictEqual(
    ids.filter((id) => permitted.some((row) => row.query === id)).map((id) => hello(id)),
  );
  expect(report.ledger.filter((row) => !permitted.includes(row))).toStrictEqual(
    ids.map((id) => post(id)),
  );
  expect(report.turns.map((turn) => turn.wire.length)).toStrictEqual(ids.map(() => 1));
}

export function only<T>(items: ReadonlyArray<T>) {
  expect(items).toHaveLength(1);
  const [item] = items;
  assert(item !== undefined);
  return item;
}

export function rawResult(turn: TurnReport) {
  return only(turn.sdk.filter((message) => message.type === "result"));
}

export function terminal(turn: TurnReport) {
  const event = only(
    turn.events.filter((entry) => ["done", "tool_calls", "failed"].includes(entry.type)),
  );
  expect(turn.events.at(-1)).toStrictEqual(event);
  return event;
}

export function text(turn: TurnReport) {
  return turn.events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []));
}

export function expectDone(turn: TurnReport, chunks: ReadonlyArray<string>) {
  expect(terminal(turn)).toStrictEqual({ type: "done", reason: "stop" });
  expect(text(turn)).toStrictEqual(chunks);
  expect(rawResult(turn)).toMatchObject({ is_error: false, num_turns: 1, stop_reason: "end_turn" });
  expect(turn.retryNotices).toStrictEqual([]);
}

export function expectTool(turn: TurnReport, name: string, field: string) {
  const wire = only(turn.wire);
  const tool = only((wire.tools ?? []).filter((entry) => entry.name.startsWith("mcp__pi__")));
  expect(tool.name).toBe(`mcp__pi__${name}`);
  expect(tool.input_schema).toMatchObject({ type: "object", required: [field] });
  expect(tool.input_schema).toHaveProperty("properties", { [field]: { type: "string" } });
  expect(tool.defer_loading ?? false).toBe(false);
}

export function expectLaunch(turn: TurnReport, selected: { version: string; executable: string }) {
  expect(only(turn.init).version).toBe(selected.version);
  expect(turn.spawned).toStrictEqual([{ command: selected.executable, address: "127.0.0.1" }]);
}

export function expectPromptTotals(turn: TurnReport, promptTotal: number) {
  const result = rawResult(turn);
  const u = result.usage;
  expect(u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens).toBe(
    promptTotal,
  );
  const m = only(Object.values(result.modelUsage));
  expect(m.inputTokens + m.cacheReadInputTokens + m.cacheCreationInputTokens).toBe(promptTotal);
}
