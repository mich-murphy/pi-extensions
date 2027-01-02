import { mkdir, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createHost, createLedger, rowAt, rowId } from "./support/index.ts";

const enoent = "ENOENT: no such file or directory, open 'missing.txt'";
function inspectSettlement(work: Promise<void>) {
  let done = false;
  void work.then(() => {
    done = true;
    return undefined;
  });
  return () => done;
}

describe("Signals and compaction shutdown", () => {
  test("disposes the compaction deadline when the work completes early", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "before-shutdown");
    await host.endRun();
    expect(vi.getTimerCount()).toBe(0);
    await host.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("records a nested failure, not the wrapper rethrow or feedback itself", async () => {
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
      ],
    });
  });

  test("writes no ledger events when recording is off", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.command("off");
    await host.failure("read", "read-1", enoent);
    await host.endRun();
    await host.shutdown();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("joins startup compaction without producing new rows for a nested success", async () => {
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
    const parent = { name: "codemode", id: "parent" };
    const late = { name: "bash", id: "late", parent: "parent" };
    await host.startCall(parent);
    await host.startCall(late);
    const closing = host.shutdown();
    const closed = inspectSettlement(closing);
    await vi.advanceTimersByTimeAsync(0);
    expect(closed()).toBe(false);
    await host.endCall(late, { result: { content: [] }, isError: false });
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    compact.resolve(undefined);
    await closing;
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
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
    const joined = host.shutdown();
    const joinedClosed = inspectSettlement(joined);
    await vi.advanceTimersByTimeAsync(0);
    expect(joinedClosed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(closed()).toBe(true);
    expect(joinedClosed()).toBe(true);
    await Promise.all([work, joined]);
    compact.resolve(undefined);
  });

  test("does not inspect successful tool output", async () => {
    const host = createHost(await createLedger());
    const content = vi.fn<() => []>(() => []);
    const result = Object.defineProperty({}, "content", { get: content });
    await host.call({ name: "read", id: "ok" }, { isError: false, result });
    expect(content).not.toHaveBeenCalled();
  });

  test("does not write call counts even for special, empty and long tool names", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.success("read", "first");
    await host.endRun();
    const long = "x".repeat(129);
    for (const name of ["_lookup", "__proto__", "constructor", "", "工具🔎", long]) {
      await host.success(name, `special-${name}`);
    }
    await host.endRun();
    await host.shutdown();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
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
