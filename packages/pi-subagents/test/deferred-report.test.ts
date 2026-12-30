import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { REPORT_TYPE } from "../view.ts";
import { answered, reportBodies } from "./fixtures/coordinator-host.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;

async function heldBack() {
  f.s.autoDeliver = false;
  const parent = await f.open();
  await parent.call("spawn", { name: "A", task: "a" });
  const a = await f.at(0);
  a.start();
  a.end(answered("ONCE"));
  await vi.advanceTimersByTimeAsync(10);
  expect(parent.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true]);
  return parent;
}

const started = async (parent: Awaited<ReturnType<typeof heldBack>>) =>
  parent.emit("before_agent_start", {
    messageType: "custom",
    message: { customType: REPORT_TYPE },
    systemPromptOptions: { sections: {} },
  });

const finishAnother = async (parent: Awaited<ReturnType<typeof heldBack>>) => {
  await parent.call("spawn", { name: "B", task: "b" });
  const b = await f.at(1);
  b.start();
  b.end(answered("NEWER"));
  await vi.advanceTimersByTimeAsync(5000);
};

describe("a report whose turn Pi holds back", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f = fixture();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await f.close();
  });

  test("is not sent again while main stays idle", async () => {
    const parent = await heldBack();
    await vi.advanceTimersByTimeAsync(5000);
    expect(parent.reports).toHaveLength(1);
  });

  test("is not sent again when the earlier run finishes settling after Escape", async () => {
    const parent = await heldBack();
    await parent.settle(true);
    expect(parent.reports).toHaveLength(1);
  });

  test("is left out of another turn that finishes first", async () => {
    const parent = await heldBack();
    await parent.settle(false);
    expect(reportBodies(f.s)).toStrictEqual([]);
    expect(parent.reports).toHaveLength(1);
  });

  test("is sent once more if its turn started but never recorded it", async () => {
    const parent = await heldBack();
    await started(parent);
    f.s.autoDeliver = true;
    await parent.settle(true);
    await vi.advanceTimersByTimeAsync(5000);
    const [first, again] = parent.reports;
    expect(parent.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true, false]);
    expect(again?.message).toStrictEqual(first?.message);
    expect(f.read().messages).toStrictEqual([]);
  });

  test("asks for no second turn if its turn failed to start, and goes in with the next one", async () => {
    const parent = await heldBack();
    await started(parent);
    await vi.advanceTimersByTimeAsync(5000);
    expect(parent.reports).toHaveLength(1);
    await parent.settle(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(reportBodies(f.s)).toStrictEqual([parent.reports[0]?.message.content]);
    expect(parent.reports).toHaveLength(1);
    expect(f.read().messages).toStrictEqual([]);
  });

  test("is not sent again after a reload, only after reopening", async () => {
    const parent = await heldBack();
    await parent.emit("session_shutdown", { reason: "reload" });
    const reloaded = await f.open("reload");
    await vi.advanceTimersByTimeAsync(5000);
    expect(reloaded.reports).toStrictEqual([]);
    await reloaded.emit("session_shutdown", { reason: "quit" });
    f.s.autoDeliver = true;
    const reopened = await f.open("resume");
    await vi.advanceTimersByTimeAsync(10);
    expect(reopened.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true]);
  });

  test("is sent again on returning to a session left while the extension was unloaded", async () => {
    const parent = await heldBack();
    await parent.emit("session_shutdown", { reason: "reload" });
    f.s.autoDeliver = true;
    const returned = await f.open("resume");
    await vi.advanceTimersByTimeAsync(5000);
    expect(returned.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true]);
    expect(f.read().messages).toStrictEqual([]);
  });

  test("asks for no second turn if its turn ended without recording it", async () => {
    const parent = await heldBack();
    await started(parent);
    await parent.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(parent.reports).toHaveLength(1);
  });

  test("goes in ahead of a newer report, which asks for its own turn", async () => {
    const parent = await heldBack();
    await started(parent);
    f.s.autoDeliver = true;
    await finishAnother(parent);
    const [first, again] = parent.reports;
    expect(parent.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true, false, true]);
    expect(again?.message).toStrictEqual(first?.message);
    expect(f.read().messages).toStrictEqual([]);
  });

  test("asks for no second turn after a newer report was recorded without it", async () => {
    const parent = await heldBack();
    await started(parent);
    await finishAnother(parent);
    for (const { message } of parent.reports.slice(-1)) {
      parent.persist(message);
    }
    await started(parent);
    await parent.emit("agent_settled", { aborted: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(parent.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true, false, true]);
    expect(f.read().messages.map(({ id }) => id)).toStrictEqual([
      parent.reports[0]?.message.details.id,
    ]);
  });

  test("is not sent again by the runtime that replaces one whose lock was lost", async () => {
    const parent = await heldBack();
    f.expire();
    await parent.emit("session_shutdown", { reason: "reload" });
    const reloaded = await f.open("reload");
    await vi.advanceTimersByTimeAsync(5000);
    expect(reloaded.reports).toStrictEqual([]);
    expect(f.read().messages).toHaveLength(1);
  });

  test("holds back a newer report as well", async () => {
    const parent = await heldBack();
    await finishAnother(parent);
    expect(parent.reports).toHaveLength(1);
  });

  test("still asks for a turn when an earlier report's turn is only settling", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    await parent.call("spawn", { name: "B", task: "b" });
    const a = await f.at(0);
    const b = await f.at(1);
    a.start();
    b.start();
    a.end(answered("FIRST"));
    await vi.advanceTimersByTimeAsync(10);
    f.s.idle = true;
    b.end(answered("SECOND"));
    await vi.advanceTimersByTimeAsync(10);
    expect(parent.reports.map(({ triggerTurn }) => triggerTurn)).toStrictEqual([true, true]);
  });
});
