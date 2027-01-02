import { describe, expect, test, vi } from "vitest";
import { themedUi } from "../../../test-support/themed-ui.ts";
import { createFooter } from "../footer.ts";
import type { LedgerRead } from "../ledger.ts";
import { createHost, createLedger, ledgerFaults, resolve, signal } from "./support/index.ts";

const dot = "<dim>feedback </dim><accent>●</accent>";
const ready = { skipped: 0, events: [signal(101, "first"), signal(102, "second")] };
const empty = { skipped: 0, events: [] };
const params = {
  kind: "tool_error",
  area: "pi",
  component: "read",
  summary: "Read failed",
  expected: "File",
  actual: "Read failed",
  impact: "blocked",
} as const;

async function nextStatus(host: ReturnType<typeof createHost>) {
  const next = Promise.withResolvers<(typeof host.statusCalls)[number]>();
  host.hooks.status = (status) => {
    delete host.hooks.status;
    next.resolve(status);
  };
  return next.promise;
}

describe("Feedback footer lifecycle", () => {
  test("does not start compaction or attach the footer when startup arrives during shutdown", async () => {
    const ledger = await createLedger();
    const compact = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const read = vi.fn<() => Promise<LedgerRead>>(async () => ready);
    const host = createHost(ledger, { dependencies: { compact, read } });
    const startupWaiting = Promise.withResolvers<undefined>();
    const resumeStartup = Promise.withResolvers<undefined>();
    const shutdownWaiting = Promise.withResolvers<undefined>();
    const resumeShutdown = Promise.withResolvers<undefined>();
    host.hooks.beforeStart = async () => {
      startupWaiting.resolve(undefined);
      await resumeStartup.promise;
    };
    host.pi.on("session_shutdown", async () => {
      shutdownWaiting.resolve(undefined);
      await resumeShutdown.promise;
    });

    const starting = host.start();
    await startupWaiting.promise;
    const stopping = host.shutdown();
    await shutdownWaiting.promise;
    resumeStartup.resolve(undefined);
    await starting;
    resumeShutdown.resolve(undefined);
    await stopping;
    expect(compact).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(host.statusCalls).toStrictEqual([]);
  });

  test.each([
    { group: "one owned session", events: [signal(101, "first")], text: undefined },
    { group: "two owned sessions", events: ready.events, text: dot },
    {
      group: "two unattributed sessions",
      events: [
        signal(101, "first", { owner: "unattributed" }),
        signal(102, "second", { owner: "unattributed" }),
      ],
      text: undefined,
    },
    { group: "a resolved group", events: [...ready.events, resolve(103)], text: undefined },
  ])("the footer shows only ready groups: $group", async ({ events, text }) => {
    const ledger = await createLedger();
    await ledger.writeRows(events);
    const host = createHost(ledger);
    const status = nextStatus(host);
    await host.start();
    await expect(status).resolves.toStrictEqual({ key: "feedback", text });
    expect(host.statusCalls).toStrictEqual([{ key: "feedback", text }]);
  });

  test("an idle ready footer follows a theme change", async () => {
    const themed = themedUi();
    const footer = createFooter("synthetic-ledger", async () => ready);
    footer.attach({ hasUI: true, ui: themed.ui });
    await footer.refresh(true);
    expect(themed.statuses.get("feedback")).toBe("<dark:dim>feedback <dark:accent>●");
    themed.switchTheme("light");
    expect(themed.statuses.get("feedback")).toBe("<light:dim>feedback <light:accent>●");
  });

  test("off clears a ready footer without reading, saved off reopens clear, and on evaluates again", async () => {
    const ledger = await createLedger();
    const read = vi.fn<() => Promise<LedgerRead>>(async () => ready);
    const host = createHost(ledger, { dependencies: { read } });
    const initial = nextStatus(host);
    await host.start();
    await expect(initial).resolves.toStrictEqual({ key: "feedback", text: dot });
    await host.command("off");
    expect(host.statusCalls.at(-1)).toStrictEqual({ key: "feedback", text: undefined });
    expect(host.statuses.has("feedback")).toBe(false);
    await host.emit({ type: "session_compact" });
    const reopened = host.reopen();
    await reopened.start("reload");
    expect(reopened.statusCalls).toStrictEqual([{ key: "feedback", text: undefined }]);
    expect(read.mock.calls).toStrictEqual([[ledger.file]]);
    const back = nextStatus(reopened);
    await reopened.command("on");
    await expect(back).resolves.toStrictEqual({ key: "feedback", text: dot });
    expect(read.mock.calls).toStrictEqual([[ledger.file], [ledger.file]]);
  });

  test("reads only after startup compaction, after compaction events and on successful filing, not normal turns", async () => {
    const ledger = await createLedger();
    const compact = Promise.withResolvers<undefined>();
    const read = vi.fn<(file: string) => Promise<LedgerRead>>(async () => ledger.read());
    const host = createHost(ledger, {
      dependencies: { compact: async () => compact.promise, read },
    });
    const initial = nextStatus(host);
    await host.start();
    expect(read).not.toHaveBeenCalled();
    compact.resolve(undefined);
    await expect(initial).resolves.toStrictEqual({ key: "feedback", text: undefined });
    await host.startRun();
    await host.endRun();
    expect(read.mock.calls).toStrictEqual([[ledger.file]]);
    await ledger.writeRows(ready.events);
    const show = nextStatus(host);
    await host.emit({ type: "session_compact" });
    await expect(show).resolves.toStrictEqual({ key: "feedback", text: dot });
    await ledger.writeRaw("");
    const clear = nextStatus(host);
    await host.emit({ type: "session_compact" });
    await expect(clear).resolves.toStrictEqual({ key: "feedback", text: undefined });
    await ledger.writeRows(ready.events);
    const human = nextStatus(host);
    await host.command("read broke");
    await expect(human).resolves.toStrictEqual({ key: "feedback", text: dot });
    expect(read.mock.calls).toStrictEqual(Array.from({ length: 4 }, () => [ledger.file]));
    const model = nextStatus(host);
    await expect(host.submit(params)).resolves.toMatchObject({ details: { status: "recorded" } });
    await expect(model).resolves.toStrictEqual({ key: "feedback", text: dot });
    expect(read.mock.calls).toStrictEqual(Array.from({ length: 5 }, () => [ledger.file]));
  });

  test("startup compaction faults appear in toggle notices and a later success clears the fault", async () => {
    const ledger = await createLedger();
    const compact = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValue(undefined);
    const host = createHost(ledger, { dependencies: { compact } });
    const first = nextStatus(host);
    await host.start();
    await first;
    expect(compact).toHaveBeenCalledTimes(1);
    const afterToggle = nextStatus(host);
    await host.command("on");
    await afterToggle;
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Harness feedback is on for this session. Ledger: ${ledger.file}. Compacting it failed: disk full.`,
      },
    ]);
    const reloaded = nextStatus(host);
    await host.start("reload");
    await reloaded;
    await host.command("off");
    expect(compact).toHaveBeenCalledTimes(2);
    expect(host.notices.at(-1)).toStrictEqual({
      level: "info",
      text: `Harness feedback is off for this session. Ledger: ${ledger.file}.`,
    });
  });

  test("a startup read that rejects after off cannot add a stale failure to the next toggle", async () => {
    const ledger = await createLedger();
    const startup = Promise.withResolvers<LedgerRead>();
    const read = vi
      .fn<() => Promise<LedgerRead>>()
      .mockReturnValueOnce(startup.promise)
      .mockResolvedValue(ready);
    const host = createHost(ledger, { dependencies: { read } });
    await host.start();
    expect(read).toHaveBeenCalledTimes(1);
    await host.command("off");
    startup.reject(new Error("EACCES: read 1"));
    await startup.promise.catch(() => undefined);
    const shown = nextStatus(host);
    await host.command("on");
    await expect(shown).resolves.toStrictEqual({ key: "feedback", text: dot });
    expect(host.notices).toStrictEqual([
      { level: "info", text: `Harness feedback is off for this session. Ledger: ${ledger.file}.` },
      { level: "info", text: `Harness feedback is on for this session. Ledger: ${ledger.file}.` },
    ]);
    expect(host.statusCalls).toStrictEqual([
      { key: "feedback", text: undefined },
      { key: "feedback", text: dot },
    ]);
  });

  test("the newest started refresh wins over late successes and failures, including after detach", async () => {
    const [staleEmpty, newReady, staleConfirmed, latestFailure, detached] = [
      Promise.withResolvers<LedgerRead>(),
      Promise.withResolvers<LedgerRead>(),
      Promise.withResolvers<LedgerRead>(),
      Promise.withResolvers<LedgerRead>(),
      Promise.withResolvers<LedgerRead>(),
    ] as const;
    const reads = [staleEmpty, newReady, staleConfirmed, latestFailure, detached];
    const read = vi.fn<() => Promise<LedgerRead>>();
    for (const pending of reads) {
      read.mockReturnValueOnce(pending.promise);
    }
    const footer = createFooter("synthetic-ledger", read);
    const setStatus = vi.fn<(key: string, text: string | undefined) => void>();
    footer.attach({
      hasUI: true,
      ui: { theme: { fg: (color, text) => `<${color}>${text}</${color}>` }, setStatus },
    });
    const old = footer.refresh(true);
    await Promise.resolve(undefined);
    const newer = footer.refresh(true);
    newReady.resolve(ready);
    await newer;
    staleEmpty.resolve(empty);
    await old;
    expect(setStatus.mock.calls).toStrictEqual([["feedback", dot]]);
    const stale = footer.refresh(true);
    await Promise.resolve(undefined);
    const fail = footer.refresh(true);
    latestFailure.reject(new Error("EACCES: permission denied"));
    await fail;
    expect(footer.note()).toBe(" Reading it for the footer failed: EACCES: permission denied.");
    staleConfirmed.resolve(ready);
    await stale;
    expect(footer.note()).toBe(" Reading it for the footer failed: EACCES: permission denied.");
    expect(setStatus.mock.calls).toStrictEqual([
      ["feedback", dot],
      ["feedback", undefined],
    ]);
    const late = footer.refresh(true);
    await Promise.resolve(undefined);
    expect(read).toHaveBeenCalledTimes(5);
    footer.detach();
    detached.resolve(empty);
    await late;
    await footer.refresh(true);
    expect(footer.note()).toBe(" Reading it for the footer failed: EACCES: permission denied.");
    expect(setStatus.mock.calls).toStrictEqual([
      ["feedback", dot],
      ["feedback", undefined],
    ]);
    expect(read).toHaveBeenCalledTimes(5);
  });

  test("skips obsolete reads before compaction and cannot publish a detached read to a reattached UI", async () => {
    const reclaim = Promise.withResolvers<undefined>();
    const oldRead = Promise.withResolvers<LedgerRead>();
    const read = vi
      .fn<() => Promise<LedgerRead>>()
      .mockReturnValueOnce(oldRead.promise)
      .mockRejectedValueOnce("synthetic reader fault");
    const footer = createFooter("synthetic-ledger", read);
    const original = vi.fn<(key: string, text: string | undefined) => void>();
    const reattached = vi.fn<(key: string, text: string | undefined) => void>();
    const theme = { fg: (_color: string, text: string) => text };
    footer.attach({ hasUI: true, ui: { theme, setStatus: original } });
    const waiting = footer.refresh(true, reclaim.promise);
    const reading = footer.refresh(true);
    await Promise.resolve(undefined);
    expect(read).toHaveBeenCalledExactlyOnceWith("synthetic-ledger");
    footer.detach();
    footer.attach({ hasUI: true, ui: { theme, setStatus: reattached } });
    await footer.refresh(true);
    oldRead.resolve(ready);
    reclaim.resolve(undefined);
    await Promise.all([reading, waiting]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(original).not.toHaveBeenCalled();
    expect(reattached.mock.calls).toStrictEqual([["feedback", undefined]]);
    expect(footer.note()).toBe(" Reading it for the footer failed: synthetic reader fault.");
  });

  test("a latest read failure stays in toggle diagnostics until a new visible refresh succeeds", async () => {
    const ledger = await createLedger();
    const read = vi
      .fn<() => Promise<LedgerRead>>()
      .mockResolvedValueOnce(ready)
      .mockRejectedValueOnce(new Error("EACCES: permission denied"))
      .mockResolvedValue(empty);
    const host = createHost(ledger, { dependencies: { read } });
    const initial = nextStatus(host);
    await host.start();
    await expect(initial).resolves.toStrictEqual({ key: "feedback", text: dot });
    const cleared = nextStatus(host);
    await host.emit({ type: "session_compact" });
    await expect(cleared).resolves.toStrictEqual({ key: "feedback", text: undefined });
    await host.command("off");
    const refreshed = nextStatus(host);
    await host.command("on");
    await expect(refreshed).resolves.toStrictEqual({ key: "feedback", text: undefined });
    await host.command("off");
    const warning = " Reading it for the footer failed: EACCES: permission denied.";
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Harness feedback is off for this session. Ledger: ${ledger.file}.${warning}`,
      },
      {
        level: "info",
        text: `Harness feedback is on for this session. Ledger: ${ledger.file}.${warning}`,
      },
      { level: "info", text: `Harness feedback is off for this session. Ledger: ${ledger.file}.` },
    ]);
  });

  test("headless sessions never read or update the footer, and a stale UI detaches safely", async () => {
    const ledger = await createLedger();
    const read = vi.fn<() => Promise<LedgerRead>>(async () => ready);
    const headless = createHost(ledger, { hasUI: false, dependencies: { read } });
    await headless.start();
    await headless.command("off");
    await headless.command("on");
    expect(headless.statusCalls).toStrictEqual([]);
    expect(read).not.toHaveBeenCalled();
    const host = createHost(ledger, { dependencies: { read } });
    const first = Promise.withResolvers<undefined>();
    host.hooks.status = () => {
      first.resolve(undefined);
      throw new Error("detached UI");
    };
    await host.start();
    await first.promise;
    await host.emit({ type: "session_compact" });
    await host.command("off");
    await host.command("on");
    expect(host.statusCalls).toStrictEqual([{ key: "feedback", text: dot }]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  test("shutdown ignores a pending footer read and new commands but lets accepted reports land", async () => {
    const ledger = await createLedger();
    const startup = Promise.withResolvers<LedgerRead>();
    const read = vi.fn<() => Promise<LedgerRead>>(async () => startup.promise);
    const host = createHost(ledger, { dependencies: { read } });
    await host.start();
    expect(read).toHaveBeenCalledTimes(1);
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true }]);
    const human = host.command("accepted complaint");
    await fault.rule(0).reached;
    const model = host.submit(params);
    await host.shutdown();
    const notify = vi.fn<(text: string, level: "info" | "warning") => void>();
    const command = host.commands.get("feedback");
    const context = { ui: { notify }, sessionManager: host.session(), model: undefined };
    await command?.handler("off", context);
    await command?.handler("late complaint", context);
    startup.resolve(ready);
    await host.emit({ type: "session_compact" });
    fault.rule(0).release();
    await human;
    await expect(model).resolves.toMatchObject({ details: { status: "recorded" } });
    fault.restore();
    expect(host.statusCalls).toStrictEqual([]);
    expect(host.notices).toStrictEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(host.active()).toStrictEqual(["read", "bash", "harness_feedback"]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "user", reason: "accepted complaint" },
      { type: "report", summary: "Read failed" },
    ]);
    expect(host.session().getEntries()).toMatchObject([
      { type: "custom", customType: "feedback-report", data: { summary: "accepted complaint" } },
      { type: "custom", customType: "feedback-report", data: { summary: "Read failed" } },
    ]);
  });
});
