import { appendFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RUN_ENTRY, TEXT } from "../contract.ts";
import { answered, turn } from "./fixtures/coordinator-host.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;
type Parent = Awaited<ReturnType<typeof f.open>>;
const quit = { reason: "quit" };
const failure = { state: "failed", text: "Failed: RECORDED FAILURE" } as const;

function endUnread({ input }: Awaited<ReturnType<typeof f.at>>) {
  for (const record of [{ state: "started" }, { state: "ended", outcome: failure }]) {
    const data = { run: input.bootstrap.run, ...record };
    appendFileSync(
      input.agent.sessionFile,
      `${JSON.stringify({ type: "custom", customType: RUN_ENTRY, data })}\n`,
    );
  }
}

const reopen = async () => f.open("resume", { ...f.s, idle: true });
const texts = (parent: Parent) =>
  parent.reports.map(({ message }) => message.content.split("\n").at(-1));

describe("stopping after a failure recorded without its first message", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test.each([false, true])("the first question gets the failure (archive: %s)", async (archive) => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    endUnread(a);
    await parent.call("stop", { name: "A", archive });
    a.exit();
    await vi.waitFor(() => {
      expect(texts(parent)).toStrictEqual([failure.text]);
    });
    expect(f.read().messages.filter(({ answer }) => answer !== "none")).toStrictEqual([]);
  });
});

describe("reopening after a failure recorded without its first message", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("the first question gets the recorded failure", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    endUnread(await f.at(0));
    await parent.emit("session_shutdown", quit);
    const reopened = await reopen();
    await vi.waitFor(() => {
      expect(texts(reopened)).toStrictEqual([failure.text]);
    });
  });

  test("a question behind an unread report is interrupted, not given that failure", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.start();
    await parent.call("spawn", { name: "B", task: "b" });
    const b = await f.at(1);
    b.start();
    await a.input.onRequest(
      { action: "send", args: { to: "B", message: "QUESTION" } },
      new AbortController().signal,
    );
    b.take();
    a.end(answered("A IDLE"));
    await turn();
    b.end(answered("B REPORT"));
    const reader = await f.at(2);
    await parent.call("send", { to: "A", message: "LATER QUESTION" });
    endUnread(reader);
    await parent.emit("session_shutdown", quit);
    const reopened = await reopen();
    await vi.waitFor(() => {
      expect(texts(reopened)).toContain(TEXT.interrupted);
    });
    expect(texts(reopened)).not.toContain(failure.text);
  });
});
