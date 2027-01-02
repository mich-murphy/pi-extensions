import fs from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createCallCounter } from "../calls.ts";
import { registerFeedback } from "../feedback.ts";
import {
  createHost,
  createLedger,
  createSession,
  ledgerFaults,
  rowAt,
  rowId,
} from "./support/index.ts";

const enoent = "ENOENT: no such file or directory, open 'missing.txt'";
const ok = { result: { content: [] }, isError: false };
const parent = { name: "codemode", id: "parent" };
const late = { name: "bash", id: "late", parent: "parent" };
const read = { read: { calls: 1, failures: 0 } };
const bash = { bash: { calls: 1, failures: 0 } };

function counts(
  id: number,
  tools: Record<string, { calls: number; failures: number }>,
  at = rowAt(1),
) {
  return {
    type: "calls",
    id: rowId(id),
    at,
    session: "session-a",
    parentOrSelf: "session-a",
    piVersion: "1.10.0",
    tools,
  };
}

function inspectSettlement(work: Promise<void>) {
  let done = false;
  void work.then(() => {
    done = true;
    return undefined;
  });
  return () => done;
}

async function prepareStalledAppend() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ledger = await createLedger();
  const host = createHost(ledger);
  await host.success("read", "read-1");
  await host.startCall(parent);
  await host.startCall(late);
  const landed = Promise.withResolvers<undefined>();
  const fault = ledgerFaults(ledger.file, [
    {
      operation: "write",
      hold: true,
      after: () => {
        landed.resolve(undefined);
      },
    },
  ]);
  return { host, ledger, fault, landed: landed.promise };
}

async function expectBoundedShutdown({
  host,
  ledger,
  fault,
  landed,
}: Awaited<ReturnType<typeof prepareStalledAppend>>) {
  const closing = host.shutdown();
  const closed = inspectSettlement(closing);
  await fault.rule(0).reached;
  await host.endCall(late, ok);
  await vi.advanceTimersByTimeAsync(999);
  expect(closed()).toBe(false);
  expect(host.warnings).toStrictEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(closed()).toBe(true);
  await closing;
  expect(host.warnings).toStrictEqual([
    `pi-feedback: 2 tool-call count batches could not be confirmed in ${ledger.file}.\n`,
  ]);
  fault.rule(0).release();
  await landed;
  await expect(ledger.read()).resolves.toStrictEqual({ events: [counts(1, read)], skipped: 0 });
  fault.restore();
  expect(fault.count("write")).toBe(1);
}

describe("Signals, call totals and shutdown", () => {
  test("disposes both flush deadlines when the work completes early", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "before-flush");
    await host.endRun();
    expect(vi.getTimerCount()).toBe(0);
    await host.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [counts(1, read)], skipped: 0 });
  });

  test("reports an unstamped batch and still persists the batch from another origin", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, {
      dependencies: {
        clock: {
          ...ledger.clock,
          id: vi.fn<() => string>(ledger.clock.id).mockReturnValueOnce("invalid-id"),
        },
      },
    });
    await host.success("read", "unstamped");
    await host.switchSession(createSession("session-b"));
    await host.success("bash", "saved");
    await host.shutdown();
    expect(host.warnings).toStrictEqual([
      `pi-feedback: 1 tool-call count batch could not be confirmed in ${ledger.file}.\n`,
    ]);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [{ ...counts(1, bash), session: "session-b", parentOrSelf: "session-b" }],
      skipped: 0,
    });
  });

  test("retries a lost count write before the other shutdown work is ready", async () => {
    const ledger = await createLedger();
    await ledger.writeRaw("");
    const counter = createCallCounter(ledger.file, "1.10.0", ledger.clock);
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", fail: "before" },
      { operation: "write", nth: 2, hold: true },
    ]);
    const settle = Promise.withResolvers<undefined>();
    const report = vi.fn<(pending: number) => void>();
    counter.count({ session: "session-a", parentOrSelf: "session-a" }, "read", false);
    const closing = counter.finish(async () => settle.promise, report);
    const checkpoint = await Promise.race([
      fault.rule(1).reached.then(() => "retry"),
      closing.then(() => "deadline"),
    ]);
    fault.rule(1).release();
    settle.resolve(undefined);
    await closing;
    expect(checkpoint).toBe("retry");
    expect(report).toHaveBeenCalledExactlyOnceWith(0);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [counts(1, read)], skipped: 0 });
  });

  test("does not stamp new work after the shutdown deadline when the other work finally settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ledger = await createLedger();
    const id = vi.fn<() => string>(ledger.clock.id);
    const counter = createCallCounter(ledger.file, "1.10.0", { ...ledger.clock, id });
    const settle = Promise.withResolvers<undefined>();
    const begin = Promise.withResolvers<undefined>();
    const report = vi.fn<(pending: number) => void>();
    const closing = counter.finish(async () => {
      begin.resolve(undefined);
      await settle.promise;
    }, report);
    await begin.promise;
    await vi.advanceTimersByTimeAsync(0);
    counter.count({ session: "session-a" }, "read", false);
    const doNotSettle = vi.fn<() => Promise<void>>(async () => undefined);
    await expect(counter.flush(doNotSettle)).resolves.toBe(1);
    expect(doNotSettle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    await closing;
    expect(report).toHaveBeenCalledExactlyOnceWith(1);
    settle.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(id).not.toHaveBeenCalled();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("does not stamp a queued turn flush after shutdown expires during an append", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ledger = await createLedger();
    await ledger.writeRaw("");
    const id = vi.fn<() => string>(ledger.clock.id);
    const counter = createCallCounter(ledger.file, "1.10.0", { ...ledger.clock, id });
    const afterClose = Promise.withResolvers<undefined>();
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", hold: true },
      {
        operation: "close",
        after: () => {
          afterClose.resolve(undefined);
        },
      },
    ]);
    const settle = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const report = vi.fn<(pending: number) => void>();
    const origin = { session: "session-a", parentOrSelf: "session-a" };
    counter.count(origin, "read", false);
    const first = counter.flush(settle);
    await fault.rule(0).reached;
    counter.count(origin, "bash", false);
    const second = counter.flush(settle);
    const closing = counter.finish(settle, report);
    try {
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([first, second, closing]);
      expect(report).toHaveBeenCalledExactlyOnceWith(2);
    } finally {
      fault.rule(0).release();
      await afterClose.promise;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(id).toHaveBeenCalledTimes(1);
    expect(fault.count("write")).toBe(1);
    await expect(ledger.readRaw()).resolves.toBe(`${JSON.stringify(counts(1, read))}\n`);
  });

  test("ordinary and shutdown flushes each write only the calls not already confirmed", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.endRun();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    await host.success("read", "read-1");
    await host.endRun();
    await host.success("read", "read-2");
    await host.shutdown();
    await host.shutdown();
    expect(host.warnings).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [counts(1, read), counts(2, read)],
      skipped: 0,
    });
  });

  test("records a nested failure but counts the rethrow as a nonfailure and ignores feedback itself", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const wrapper = { name: "codemode", id: "cm" };
    await host.startCall(wrapper);
    await host.call(
      { name: "read", id: "cm/1", parent: "cm" },
      { result: { content: [{ type: "text", text: enoent }] }, isError: true },
    );
    await host.endCall(wrapper, {
      result: { content: [{ type: "text", text: `Script failed\nScript error:\n${enoent}` }] },
      isError: true,
    });
    await host.failure("harness_feedback", "fb-1", "disk full");
    await host.shutdown();
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        {
          type: "signal",
          id: rowId(1),
          at: rowAt(1),
          session: "session-a",
          parentOrSelf: "session-a",
          owner: "unattributed",
          fingerprint: `read: ${enoent}`,
          tool: "read",
          toolCallId: "cm/1",
          error: enoent,
          piVersion: "1.10.0",
        },
        counts(2, { codemode: { calls: 1, failures: 0 }, read: { calls: 1, failures: 1 } }),
      ],
    });
  });

  test("off completions and their flushes do not manufacture any ledger events", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.command("off");
    await host.failure("read", "read-1", enoent);
    await host.endRun();
    await host.shutdown();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    expect(host.warnings).toStrictEqual([]);
  });

  test("flushes separate call batches for the captured session, lineage and model", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model: { provider: "claude", id: "claude-opus" } });
    await host.success("read", "first");
    host.setModel({ provider: "openai", id: "gpt-6.2-sol" });
    await host.success("read", "second");
    await host.switchSession(createSession("session-a", { header: null }));
    await host.success("bash", "third");
    await host.switchSession(createSession("session-b"));
    host.setModel(undefined);
    await host.success("bash", "fourth");
    await host.switchSession(createSession("flush-session"));
    await host.endRun();
    const { parentOrSelf, ...noParent } = counts(3, bash);
    expect(parentOrSelf).toBe("session-a");
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        { ...counts(1, read), model: "claude/claude-opus" },
        { ...counts(2, read), model: "openai/gpt-6.2-sol" },
        { ...noParent, model: "openai/gpt-6.2-sol" },
        { ...counts(4, bash), session: "session-b", parentOrSelf: "session-b" },
      ],
    });
  });

  test.each([
    {
      label: "lost turn append",
      fail: "before",
      times: 1,
      slots: ["new", "retry", "later", "end"],
    },
    {
      label: "landed turn append",
      fail: "after",
      times: 1,
      slots: ["new", "retry", "retry", "later", "end"],
    },
    {
      label: "landed turn and first shutdown appends",
      fail: "after",
      times: 2,
      slots: ["new", "retry", "retry", "later", "retry", "end"],
    },
  ] as const)(
    "retries a $label with identical stamped bytes and counts each accepted call once",
    async ({ fail, times, slots }) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      await host.success("read", "ok-before");
      await host.failure("read", "error-before", enoent);
      const before = await ledger.readRaw();
      const initialRaw = before.trimEnd();
      const fault = ledgerFaults(ledger.file, [{ operation: "write", fail, times }]);
      await host.endRun();
      await host.command("on");
      expect(host.notices.at(-1)).toStrictEqual({
        level: "info",
        text: `Harness feedback is on for this session. Ledger: ${ledger.file}. 1 tool-call count batch could not be confirmed.`,
      });
      ledger.clock.advance(100);
      await host.success("read", "ok-after");
      await host.shutdown();
      fault.restore();
      const { events, skipped } = await ledger.read();
      const initial = {
        type: "signal",
        id: rowId(1),
        at: rowAt(1),
        session: "session-a",
        parentOrSelf: "session-a",
        owner: "unattributed",
        fingerprint: `read: ${enoent}`,
        tool: "read",
        toolCallId: "error-before",
        error: enoent,
        piVersion: "1.10.0",
      };
      const retry = counts(2, { read: { calls: 2, failures: 1 } });
      const later = counts(3, read, rowAt(101));
      expect({ events, skipped }).toStrictEqual({ events: [initial, retry, later], skipped: 0 });
      const raw = await ledger.readLines();
      const bySlot = {
        new: initialRaw,
        retry: JSON.stringify(retry),
        later: JSON.stringify(later),
        end: "",
      };
      expect(raw).toStrictEqual(slots.map((slot) => bySlot[slot]));
      expect(host.warnings).toStrictEqual([]);
    },
  );

  test.each([
    { kind: "two lost writes", fail: "before", rawRows: 0 },
    { kind: "two landed writes", fail: "after", rawRows: 2 },
  ] as const)(
    "overlapping shutdowns share the same two attempts and warning after $kind",
    async ({ fail, rawRows }) => {
      const ledger = await createLedger();
      await ledger.writeRaw("");
      const host = createHost(ledger);
      await host.success("read", "read-1");
      const fault = ledgerFaults(ledger.file, [{ operation: "write", fail, times: 2 }]);
      await Promise.all([host.shutdown(), host.shutdown()]);
      expect(fault.count("write")).toBe(2);
      fault.restore();
      expect(host.warnings).toStrictEqual([
        `pi-feedback: 1 tool-call count batch could not be confirmed in ${ledger.file}.\n`,
      ]);
      const rawRow = `${JSON.stringify(counts(1, read))}\n`;
      await expect(ledger.readRaw()).resolves.toBe(rawRow.repeat(rawRows));
      await expect(ledger.read()).resolves.toStrictEqual({
        skipped: 0,
        events: Array.from({ length: rawRows / 2 }, () => counts(1, read)),
      });
    },
  );

  test("sends the default shutdown warning to file descriptor two", async () => {
    const ledger = await createLedger();
    await mkdir(ledger.file, { recursive: true });
    const host = createHost(ledger, {
      register: (pi, { writeWarning: _injected, ...deps }) => {
        registerFeedback(pi, deps);
      },
    });
    const write = vi.spyOn(fs, "writeSync");
    syncBuiltinESMExports();
    try {
      await host.start();
      await host.success("read", "read-1");
      await host.shutdown();
      expect(write).toHaveBeenCalledWith(
        2,
        `pi-feedback: 1 tool-call count batch could not be confirmed in ${ledger.file}.\n`,
      );
    } finally {
      write.mockRestore();
      syncBuiltinESMExports();
    }
  });

  test("shutdown still resolves when the warning sink throws EPIPE", async () => {
    const ledger = await createLedger();
    const warn = vi.fn<(text: string) => void>(() => {
      throw Object.assign(new Error("broken stderr"), { code: "EPIPE" });
    });
    const host = createHost(ledger, { dependencies: { writeWarning: warn } });
    await host.success("read", "read-1");
    const fault = ledgerFaults(ledger.file, [{ operation: "write", fail: "before", times: 2 }]);
    await expect(host.shutdown()).resolves.toBeUndefined();
    fault.restore();
    expect(warn.mock.calls).toStrictEqual([
      [`pi-feedback: 1 tool-call count batch could not be confirmed in ${ledger.file}.\n`],
    ]);
  });

  test("a nested completion arriving during a held shutdown append gets a second drain", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "read-1");
    await host.startCall(parent);
    await host.startCall(late);
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true }]);
    const closing = host.shutdown();
    const joined = host.shutdown();
    await fault.rule(0).reached;
    await host.endCall(late, ok);
    fault.rule(0).release();
    await Promise.all([closing, joined]);
    fault.restore();
    expect(host.warnings).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({
      events: [counts(1, read), counts(2, bash)],
      skipped: 0,
    });
  });

  test("shutdown retries a landed old-session batch while draining later nested calls from two origins", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "read-1");
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true, fail: "after" }]);
    const turn = host.endRun();
    await fault.rule(0).reached;
    await host.startCall(parent);
    await host.startCall(late);
    await host.endCall(late, ok);
    await host.switchSession(createSession("session-b"));
    host.setModel({ provider: "claude", id: "claude-opus" });
    const second = { ...late, id: "later" };
    await host.startCall(second);
    const closing = host.shutdown();
    await host.endCall(second, ok);
    ledger.clock.advance(100);
    fault.rule(0).release();
    await Promise.all([turn, closing]);
    fault.restore();
    expect(host.warnings).toStrictEqual([]);
    const first = counts(1, read);
    const oldLate = counts(2, bash, rowAt(101));
    const newLate = {
      ...counts(3, bash, rowAt(101)),
      session: "session-b",
      parentOrSelf: "session-b",
      model: "claude/claude-opus",
    };
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [first, oldLate, newLate],
    });
    const raw = await ledger.readLines();
    expect(raw).toHaveLength(5);
    expect(raw.at(1)).toBe(raw.at(0));
  });

  test("joins startup compaction and drains a nested completion that arrives while waiting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ledger = await createLedger();
    const compact = Promise.withResolvers<undefined>();
    const runCompact = vi.fn<() => Promise<void>>(async () => {
      await compact.promise;
      await ledger.writeRaw("");
    });
    const host = createHost(ledger, { dependencies: { compact: runCompact } });
    await host.start();
    expect(runCompact).toHaveBeenCalledExactlyOnceWith();
    await host.startCall(parent);
    await host.startCall(late);
    const closing = host.shutdown();
    const closed = inspectSettlement(closing);
    await vi.advanceTimersByTimeAsync(0);
    expect(closed()).toBe(false);
    await host.endCall(late, ok);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    compact.resolve(undefined);
    await closing;
    expect(host.warnings).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [counts(1, bash)], skipped: 0 });
  });

  test("shutdown does not wait beyond its budget for startup compaction", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const compact = Promise.withResolvers<undefined>();
    const host = createHost(await createLedger(), {
      dependencies: { compact: async () => compact.promise },
    });
    await host.start();
    const work = host.shutdown();
    const closed = inspectSettlement(work);
    await vi.advanceTimersByTimeAsync(999);
    expect(closed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed()).toBe(true);
    await work;
    compact.resolve(undefined);
    expect(host.warnings).toStrictEqual([]);
  });

  test("bounds an append stalled in shutdown and never starts a new pass after close", async () => {
    const stalled = await prepareStalledAppend();
    await expectBoundedShutdown(stalled);
  });

  test.each([
    { label: "during the turn flush", elapsed: 0, settled: false },
    { label: "after the turn flush times out", elapsed: 999, settled: true },
  ])("bounds shutdown independently of an append stalled $label", async ({ elapsed, settled }) => {
    const stalled = await prepareStalledAppend();
    const turn = stalled.host.endRun();
    const turnFinished = inspectSettlement(turn);
    await stalled.fault.rule(0).reached;
    await vi.advanceTimersByTimeAsync(elapsed);
    expect(turnFinished()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnFinished()).toBe(settled);
    await expectBoundedShutdown(stalled);
    await turn;
  });

  test("counts special, empty and long tool names as sorted ledger keys", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "first");
    await host.endRun();
    const long = "x".repeat(129);
    for (const name of ["_lookup", "__proto__", "constructor", "", "工具🔎", long]) {
      await host.success(name, `special-${name}`);
    }
    await host.endRun();
    const one = { calls: 1, failures: 0 };
    const specials = {
      "": one,
      ["__proto__"]: one,
      _lookup: one,
      constructor: one,
      [long]: one,
      "工具🔎": one,
    };
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toHaveLength(2);
    expect(
      events
        .filter((event) => event.type === "calls")
        .map((event) => ({
          ...event,
          tools: Object.entries(event.tools),
        })),
    ).toStrictEqual([
      { ...counts(1, read), tools: Object.entries(read) },
      { ...counts(2, specials), tools: Object.entries(specials) },
    ]);
    const raw = await ledger.readLines();
    expect(raw.at(1)).toBe(JSON.stringify(counts(2, specials)));
  });

  test.each([
    {
      first: "successful tool",
      name: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "Error repeated" }] },
      initial: [],
    },
    {
      first: "failed feedback tool",
      name: "harness_feedback",
      isError: true,
      result: { content: [{ type: "text", text: "Error repeated" }] },
      initial: [],
    },
    {
      first: "repeated text around opaque content",
      name: "bash",
      isError: true,
      result: {
        content: [
          { type: "text", text: "Error repeated" },
          { type: "image", data: "", mimeType: "image/png" },
          { type: "text", text: "Beta\n%j" },
          { type: "text", text: "Error repeated" },
        ],
      },
      initial: ["Error repeated\nBeta\n%j\nError repeated"],
    },
    {
      first: "incorrectly typed text pieces",
      name: "bash",
      isError: true,
      result: { content: [{ type: "text", text: 1 }, null, { type: "text", text: "valid" }] },
      initial: ["valid"],
    },
    {
      first: "malformed content envelope",
      name: "bash",
      isError: true,
      result: { content: "not a list" },
      initial: [""],
    },
    { first: "empty content", name: "bash", isError: true, result: { content: [] }, initial: [""] },
  ])(
    "records only actual external failures and keeps evidence from $first",
    async ({ name, isError, result, initial }) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      await host.call({ name, id: "first" }, { isError, result });
      await host.failure("bash", "second", "Recovered");
      await host.command("on");
      expect(host.notices.at(-1)).toStrictEqual({
        level: "info",
        text: `Harness feedback is on for this session. Ledger: ${ledger.file}.`,
      });
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(events).toMatchObject([
        ...initial.map((error) => ({ type: "signal", tool: "bash", toolCallId: "first", error })),
        {
          type: "signal",
          tool: "bash",
          toolCallId: "second",
          error: "Recovered",
          owner: "unattributed",
          fingerprint: "bash: Recovered",
          session: "session-a",
          parentOrSelf: "session-a",
          piVersion: "1.10.0",
        },
      ]);
    },
  );

  test("passes structured failure evidence to attribution without altering its text", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const notice =
      "[Binary-like bash output quarantined by pi-claude and kept out of context (4,096 characters).]";
    const text = `${notice}\n\nCommand exited with code 1`;
    for (const [id, output] of [
      ["sanitized", text],
      ["quoted", notice],
    ] as const) {
      await host.call(
        { name: "bash", id },
        {
          result: {
            content: [{ type: "text", text }],
            structuredContent: { output, exit_code: 1, truncated: false, wall_time_seconds: 0.2 },
          },
          isError: true,
        },
      );
    }
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", toolCallId: "sanitized", owner: "pi-claude", error: text },
      { type: "signal", toolCallId: "quoted", owner: "unattributed", error: text },
    ]);
  });

  test("a signal write fault is diagnosed, does not link and does not block a later failure", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await mkdir(dirname(ledger.file), { recursive: true });
    await mkdir(ledger.file);
    await host.failure("bash", "first", "Error repeated");
    await rmdir(ledger.file);
    await host.failure("bash", "second", "Recovered");
    await host.command("on");
    expect(host.notices.at(-1)).toStrictEqual({
      level: "info",
      text: `Harness feedback is on for this session. Ledger: ${ledger.file}. 1 tool errors could not be written to it.`,
    });
    await host.command("the shell failed");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", tool: "bash", toolCallId: "second", error: "Recovered" },
      { type: "user", reason: "the shell failed", toolCallIds: ["second"] },
    ]);
  });
});
