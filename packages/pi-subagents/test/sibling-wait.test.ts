import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { answered, turn } from "./fixtures/coordinator-host.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;

describe("a waiting call", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("from main does not replace the report owed for main's other question", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.start();
    const waiting = parent.call("send", { to: "A", message: "SECOND", wait: true });
    await turn();
    a.take();
    a.end(answered("SHARED ANSWER"));
    await expect(waiting).resolves.toStrictEqual({ text: "SHARED ANSWER" });
    await vi.waitFor(() => {
      expect(parent.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual(
        ["SHARED ANSWER"],
      );
    });
  });

  test("from a sibling does not replace the report owed for its other question, as its script may already be gone", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.start();
    await parent.call("spawn", { name: "B", task: "b" });
    const b = await f.at(1);
    b.start();
    const { signal } = new AbortController();
    await a.input.onRequest({ action: "send", args: { to: "B", message: "FIRST" } }, signal);
    const waiting = a.input.onRequest(
      { action: "send", args: { to: "B", message: "SECOND", wait: true } },
      signal,
    );
    await turn();
    b.take();
    b.end(answered("SHARED ANSWER"));
    await expect(waiting).resolves.toStrictEqual({
      action: "send",
      answer: { text: "SHARED ANSWER" },
    });
    const owed = f
      .read()
      .messages.filter(({ from }) => from.kind === "subagent")
      .filter(({ to }) => to.conversation === a.input.agent.conversation);
    expect(owed.map(({ text }) => text.split("\n").at(-1))).toStrictEqual(["SHARED ANSWER"]);
  });
});
