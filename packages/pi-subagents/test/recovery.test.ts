import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { startChild } from "../child-process.ts";
import { childSessions } from "../child-session.ts";
import type { StartChild } from "../contract.ts";
import { RUN_ENTRY, TEXT } from "../contract.ts";
import { answered, choice, second, reportBodies, turn } from "./fixtures/coordinator-host.ts";
import { fixture, transcriptText } from "./fixtures/run-store.ts";
import { transcriptChild } from "./fixtures/transcript-child.ts";

let f: ReturnType<typeof fixture>;
const task = { name: "A", task: "a" };
const quit = { reason: "quit" };
const aborted = { error: TEXT.endedWithoutAnswer("aborted") };

async function twoPendingReports(present: number) {
  f.s.autoDeliver = false;
  const p = await f.open();
  for (const name of ["A", "B"]) {
    await p.call("spawn", { name, task: name });
  }
  for (const run of [await f.at(0), await f.at(1)]) {
    run.start();
    run.end(answered(run.input.agent.name));
  }
  await vi.waitFor(() => {
    expect(p.reports).toHaveLength(2);
  });
  for (const { message } of p.reports.slice(0, present)) {
    p.persist(message);
  }
  f.s.idle = false;
  return p;
}

describe("parent ownership and recovery", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("a completed answer stays the last answer when a later steer was unread", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await p.call("send", { to: "A", message: "late" });
    const path = child.input.agent.sessionFile;
    SessionManager.open(path, dirname(path)).appendCustomEntry(RUN_ENTRY, {
      run: child.input.bootstrap.run,
      state: "ended",
      outcome: answered("DONE"),
    });
    const answer = { state: "idle", text: "DONE" };
    for (const reopened of [await f.crash(), await f.crash()]) {
      await expect(reopened.call("answer", { name: "A" })).resolves.toStrictEqual(answer);
    }
  });

  test("a send during reload is on disk before it is acknowledged", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await p.emit("session_shutdown", { reason: "reload" });
    const sent = await child.input.onRequest(
      { action: "send", args: { to: "main", message: "NOTE" } },
      new AbortController().signal,
    );
    expect(sent).toStrictEqual({ action: "send", answer: { sent: true } });
    expect(f.read().messages.map(({ text }) => text)).toContainEqual(
      expect.stringContaining("NOTE"),
    );
    const reloaded = await f.open("reload");
    await vi.waitFor(() => {
      expect(reloaded.prompts).toHaveLength(1);
    });
  });

  test("a sibling can wake an idle helper after the old reload context is invalidated", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    await p.call("spawn", { name: "B", task: "b" });
    const b = await f.at(1);
    b.start();
    b.end(answered("done"));
    await vi.waitFor(() => {
      expect(p.reports).toHaveLength(1);
    });
    await p.emit("session_shutdown", { reason: "reload" });
    await a.input.onRequest(
      { action: "send", args: { to: "B", message: "RELOAD QUESTION" } },
      new AbortController().signal,
    );
    const resumed = await f.at(2);
    resumed.start();
    expect(transcriptText(resumed)).toContain("RELOAD QUESTION");
    await f.open("reload");
  });

  test("a failed archive stops the helper and its unread work waits for a new input", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const old = await f.at(0);
    f.failSaves((content) => content.includes('"archived":true'));
    await expect(p.call("stop", { name: "A", archive: true })).rejects.toThrow("ENOSPC");
    expect(old.live()).toBe(false);
    expect(f.runs).toHaveLength(1);
    await p.call("send", { to: "A", message: "WAKE" });
    const resumed = await f.at(1);
    resumed.start();
    resumed.take();
    expect(resumed.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual(["a", "WAKE"]);
  });

  test("a failed main acknowledgment is reported once and does not repeat the report", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    child.end(answered("x"));
    await vi.waitFor(() => {
      expect(p.reports).toHaveLength(1);
    });
    let attempts = 0;
    f.failSaves(() => ++attempts < 3);
    await p.settle(false);
    await vi.waitFor(
      () => {
        expect(f.read().messages).toStrictEqual([]);
      },
      { timeout: 3000 },
    );
    expect(attempts).toBe(3);
    expect(p.reports).toHaveLength(1);
    expect(p.notifications).toHaveLength(1);
  });

  test("a waiting parent does not repeat a report saved to disk by the previous owner", async () => {
    const p = await f.open();
    const file = f.s.file;
    writeFileSync(
      file,
      `${JSON.stringify({ type: "session", version: 3, id: f.s.owner, cwd: dirname(file), timestamp: new Date(0).toISOString() })}\n`,
    );
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    const stale = { ...f.s, entries: structuredClone(f.s.entries) };
    const q = await f.open("resume", stale);
    await expect(q.call("answer", { name: "A" })).rejects.toThrow(TEXT.heldElsewhere);
    child.end(answered("HANDOFF"));
    const report = await vi.waitFor(() => {
      const value = p.reports[0]?.message;
      expect.assert(value !== undefined);
      return value;
    });
    f.failSaves(() => true);
    SessionManager.open(file, dirname(file)).appendCustomMessageEntry(
      report.customType,
      report.content,
      true,
      report.details,
    );
    await p.settle(true);
    await p.emit("session_shutdown", quit);
    f.failSaves(() => false);
    await q.call("answer", { name: "A" });
    await q.settle(true);
    expect(reportBodies(stale)).toStrictEqual([]);
  });

  test.each([0, 1])(
    "a former owner emits nothing with %i locally recorded reports",
    async (present) => {
      const p = await twoPendingReports(present);
      const successor = { ...f.s, autoDeliver: true, entries: structuredClone(f.s.entries) };
      const q = await f.crash(successor);
      await q.call("answer", { name: "A" });
      await q.settle(false);
      expect(reportBodies(successor).map((text) => text.split("\n").at(-1))).toStrictEqual([
        "A",
        "B",
      ]);
      f.s.autoDeliver = true;
      await p.settle(true);
      expect(reportBodies(f.s)).toHaveLength(present);
    },
  );

  test("an acknowledgment that discovers lost ownership withholds the rest of the batch", async () => {
    const p = await twoPendingReports(1);
    const entries = f.s.entries;
    const successor = { ...f.s, autoDeliver: true, entries: structuredClone(entries) };
    const q = await f.open("resume", successor);
    await expect(q.call("answer", { name: "A" })).rejects.toThrow(TEXT.heldElsewhere);
    const handoff = Promise.withResolvers<unknown>();
    Object.defineProperty(f.s, "entries", {
      configurable: true,
      get() {
        Object.defineProperty(f.s, "entries", { value: entries, writable: true });
        f.expire();
        handoff.resolve(q.call("answer", { name: "A" }));
        return entries;
      },
    });
    f.s.autoDeliver = true;
    await p.settle(true);
    await expect(handoff.promise).resolves.toMatchObject({ state: "idle" });
    expect(reportBodies(f.s)).toHaveLength(1);
    await q.settle(true);
    expect(reportBodies(successor).map((text) => text.split("\n").at(-1))).toStrictEqual([
      "A",
      "B",
    ]);
  });

  test.each([false, true])(
    "an unsaved ending still respects the stop cutoff (archive %s)",
    async (archive) => {
      const p = await f.open();
      await p.call("spawn", task);
      const a = await f.at(0);
      a.start();
      await p.call("send", { to: "A", message: "unread" });
      f.failSaves(() => true);
      a.end(answered("actual ending"));
      await vi.waitFor(() => {
        expect(p.notifications).toHaveLength(1);
      });
      await expect(p.call("stop", { name: "A", archive })).rejects.toThrow("ENOSPC");
      f.failSaves(() => false);
      await vi.waitFor(
        () => {
          expect(p.reports).toHaveLength(1);
        },
        { timeout: 2000 },
      );
      expect(f.runs).toHaveLength(1);
      await expect(p.call("answer", { name: "A" })).resolves.toStrictEqual({
        state: "idle",
        text: "actual ending",
      });
      await p.call("send", { to: "A", message: "wake" });
      const next = await f.at(1);
      next.start();
      next.take();
      expect(next.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
        "unread",
        "wake",
      ]);
    },
  );

  test.each([
    ["quit during startup", 0, async (): Promise<void> => undefined],
    [
      "startup failure could not be saved",
      1,
      async (): Promise<void> => {
        f.failSaves(() => true);
        const a = await f.at(0);
        a.exit("startup failed");
      },
    ],
  ] as const)(
    "interrupted startup reports the unread send: %s",
    async (_scenario, errors, beforeQuit) => {
      const p = await f.open();
      const once = p.call("spawn", { ...task, once: true });
      await f.at(0);
      await expect(p.call("send", { to: "A", message: "unread" })).resolves.toStrictEqual({
        sent: true,
      });
      const unread = f.read().messages.at(-1)?.id;
      await beforeQuit();
      await vi.waitFor(() => {
        expect(p.notifications).toHaveLength(errors);
      });
      await p.emit("session_shutdown", quit);
      await expect(once).resolves.toStrictEqual(aborted);
      f.failSaves(() => false);
      const q = await f.open("resume");
      await vi.waitFor(() => {
        expect(q.reports.map(({ message }) => message.details.id)).toStrictEqual([
          `report:${unread}`,
        ]);
        expect(q.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
          TEXT.interrupted,
        ]);
      });
      await expect(q.call("list", {})).resolves.toMatchObject({ agents: [] });
      expect(f.runs).toHaveLength(1);
    },
  );

  test.each([
    { kind: "removed model", withoutFirstModel: true, error: TEXT.modelNotSent(choice) },
    { kind: "throwing launcher", withoutFirstModel: false, error: TEXT.failed(TEXT.notStarted) },
  ])("one-shot wake with a $kind tells the waking sender", async ({ withoutFirstModel, error }) => {
    const start = vi
      .fn<StartChild>()
      .mockImplementationOnce((input) => transcriptChild(input).run)
      .mockImplementation(() => {
        throw new Error("synthetic launcher failure");
      });
    await f.close();
    f = fixture(start);
    const p = await f.open();
    const once = p.call("spawn", { ...task, once: true });
    await vi.waitFor(() => {
      expect(start).toHaveBeenCalledTimes(1);
    });
    await p.call("stop", { name: "A" });
    await p.emit("session_shutdown", quit);
    await expect(once).resolves.toStrictEqual(aborted);
    const q = await f.open("resume", { ...f.s, withoutFirstModel });
    const wake = q.call("send", { to: "A", message: "wake" });
    const ids = f.read().messages.map(({ id }) => `report:${id}`);
    expect(ids).toHaveLength(2);
    await expect(wake).resolves.toStrictEqual({ sent: true });
    await vi.waitFor(() => {
      expect(q.reports.map(({ message }) => message.details.id)).toStrictEqual(ids.slice(1));
    });
    await expect(q.call("answer", { name: "A" })).resolves.toStrictEqual({
      state: "failed",
      text: error,
    });
    expect(q.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
      "Failed: the subagent finished its one-time task and was archived before reading this message.",
    ]);
    await expect(q.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("one-time completion tells an unread live waiter inline and reports a separate unread send", async () => {
    const p = await f.open();
    const once = p.call("spawn", { ...task, once: true });
    const a = await f.at(0);
    a.start();
    const waiting = p.call("send", { to: "A", message: "unread wait", wait: true });
    await p.call("send", { to: "A", message: "unread report" });
    const unread = f.read().messages.at(-1)?.id;
    a.end(answered("DONE"));
    await expect(once).resolves.toStrictEqual({ text: "DONE" });
    await vi.waitFor(() => {
      expect(p.reports.map(({ message }) => message.details.id)).toStrictEqual([
        `report:${unread}`,
      ]);
    });
    await expect(waiting).resolves.toStrictEqual({ error: TEXT.archivedBeforeReading });
    expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
      TEXT.archivedBeforeReading,
    ]);
    expect(f.runs).toHaveLength(1);
  });

  test("unread ordinary questions start a new run without inheriting the first answer", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    const first = f.read().messages[0]?.id;
    await p.call("send", { to: "A", message: "unread" });
    const unread = f.read().messages.at(-1)?.id;
    a.end(answered("first answer"));
    const b = await f.at(1);
    b.start();
    expect(b.input.first).toContain("\nunread");
    b.end(answered("second answer"));
    await p.settle(true);
    await vi.waitFor(() => {
      expect(
        p.reports.map(({ message }) => [message.details.id, message.content.split("\n").at(-1)]),
      ).toStrictEqual([
        [`report:${first}`, "first answer"],
        [`report:${unread}`, "second answer"],
      ]);
    });
  });

  test("a waited structured request does not become a report after reopening", async () => {
    const p = await f.open();
    const once = p.call("spawn", { ...task, once: true, schema: { type: "object" } });
    await f.at(0);
    await p.call("stop", { name: "A" });
    await p.emit("session_shutdown", quit);
    await expect(once).resolves.toStrictEqual(aborted);
    const q = await f.open("resume");
    const waiting = q.call("send", { to: "A", message: "wake", wait: true });
    const b = await f.at(1);
    b.start();
    b.take();
    b.end({ state: "answered", text: "closing text", reply: { value: 9 } });
    await expect(waiting).resolves.toStrictEqual({ text: "closing text" });
    await expect(q.call("list", {})).resolves.toMatchObject({ agents: [] });
    expect(f.read().messages).toStrictEqual([]);
    expect(q.reports).toStrictEqual([]);
  });

  test.each([
    [
      "Stop",
      false,
      (): void => {
        f.failSaves(() => false);
      },
      "stopped",
    ],
    ["failed Archive", true, (): void => undefined, "Error: ENOSPC synthetic failure"],
  ] as const)(
    "late %s holds unread work even when a finished one-shot archives",
    async (_kind, archive, prepareStop, expected) => {
      const p = await f.open();
      const once = p.call("spawn", { ...task, once: true });
      const a = await f.at(0);
      a.start();
      const heard = vi.fn<(result: unknown) => void>();
      const waiting = p.call("send", { to: "A", message: "UNREAD", wait: true }).then(heard);
      const unread = f.read().messages.at(-1)?.id;
      f.failSaves(() => true);
      a.end(answered("ONE-SHOT ANSWER"));
      await vi.waitFor(() => {
        expect(p.notifications).toHaveLength(1);
      });
      const reread = vi.spyOn(childSessions, "readRun");
      prepareStop();
      try {
        await expect(
          p.call("stop", { name: "A", archive }).then(() => "stopped", String),
        ).resolves.toBe(expected);
        expect(reread).not.toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        f.failSaves(() => false);
      }
      await expect(once).resolves.toStrictEqual({ text: "ONE-SHOT ANSWER" });
      expect(heard).not.toHaveBeenCalled();
      expect(f.read().messages).toMatchObject([{ id: unread, held: true, answer: "wait" }]);
      await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
      await p.call("send", { to: "A", message: "WAKE" });
      const b = await f.at(1);
      b.start();
      b.take();
      expect(b.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual(["UNREAD", "WAKE"]);
      b.end(answered("SECOND ANSWER"));
      await waiting;
      expect(heard).toHaveBeenCalledExactlyOnceWith({ text: "SECOND ANSWER" });
    },
  );

  test.each([
    { kind: "Stop", archive: false, repeat: [], held: 1 },
    { kind: "failed Archive", archive: true, repeat: [], held: 1 },
    { kind: "two Stops", archive: false, repeat: [{ name: "A" }], held: 2 },
  ])(
    "a send after late $kind is covered only by a newer cutoff",
    async ({ archive, repeat, held }) => {
      const p = await f.open();
      const once = p.call("spawn", { ...task, once: true });
      const a = await f.at(0);
      a.start();
      await p.call("send", { to: "A", message: "COVERED" });
      const covered = f.read().messages.at(-1)?.id;
      f.failSaves((text) => text.includes('"run":null'));
      a.end(answered("DONE"));
      await vi.waitFor(() => {
        expect(p.notifications).toHaveLength(1);
      });
      await expect(p.call("stop", { name: "A", archive })).rejects.toThrow("ENOSPC");
      await expect(p.call("send", { to: "A", message: "LATE" })).resolves.toStrictEqual({
        sent: true,
      });
      const late = f.read().messages.at(-1)?.id;
      for (const args of repeat) {
        await expect(p.call("stop", args)).rejects.toThrow("ENOSPC");
      }
      f.failSaves(() => false);
      await expect(once).resolves.toStrictEqual({ text: "DONE" });
      expect(
        f
          .read()
          .messages.filter((message) => message.held === true)
          .map(({ id }) => id),
      ).toStrictEqual([covered, late].slice(0, held));
      await p.settle(true);
      expect(
        p.reports.map(({ message }) => [message.details.id, message.content.split("\n").at(-1)]),
      ).toStrictEqual([[`report:${late}`, TEXT.archivedBeforeReading]].slice(held - 1));
      expect(f.runs).toHaveLength(1);
      await p.call("send", { to: "A", message: "WAKE" });
      const b = await f.at(1);
      b.start();
      b.take();
      expect(b.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
        ...["COVERED", "LATE"].slice(0, held),
        "WAKE",
      ]);
    },
  );

  test("menu Message restores the helper that archived while input was open", async () => {
    const input = Promise.withResolvers<string>();
    const opened = vi.fn<() => void>();
    const p = await f.open();
    const menuInput = vi
      .spyOn(await import("../view.ts"), "showSubagents")
      .mockImplementationOnce(async (_ui, controls) => {
        const selected = controls.list()[0];
        expect.assert(selected !== undefined);
        opened();
        controls.sendFromView(selected.conversation, await input.promise);
      });
    const once = p.call("spawn", { ...task, once: true });
    const a = await f.at(0);
    a.start();
    const menu = p.command();
    await vi.waitFor(() => {
      expect(opened).toHaveBeenCalledOnce();
    });
    a.end(answered("DONE"));
    await once;
    input.resolve("FROM MENU");
    await menu;
    menuInput.mockRestore();
    const resumed = await f.at(1);
    expect(resumed.input.first).toContain("FROM MENU");
  });

  test("a no-PID failure is reported once a failed transcript read is retried", async () => {
    await f.close();
    const errored = Promise.withResolvers<number | undefined>();
    f = fixture((input) =>
      startChild(new URL("../index.ts", import.meta.url), input, (_executable, args, options) => {
        const child = spawn(
          join(dirname(input.agent.sessionFile), "no-such-program"),
          args,
          options,
        );
        child.once("error", () => {
          errored.resolve(child.pid);
        });
        return child;
      }),
    );
    const p = await f.open();
    const read = vi.spyOn(childSessions, "readRun").mockImplementationOnce(() => {
      throw new Error("transient transcript read failure");
    });
    await p.call("spawn", task);
    const first = f.read().agents[0]?.run?.first;
    expect.assert(first !== undefined);
    try {
      await expect(errored.promise).resolves.toBeUndefined();
      await vi.waitFor(
        () => {
          expect(
            p.reports.map(({ message }) => [
              message.details.id,
              message.content.split("\n").at(-1),
            ]),
          ).toStrictEqual([[`report:${first}`, TEXT.failed(TEXT.notStarted)]]);
        },
        { timeout: 3000 },
      );
      expect(p.notifications).toContainEqual(
        expect.stringContaining("transient transcript read failure"),
      );
      await expect(p.call("answer", { name: "A" })).resolves.toStrictEqual({
        state: "failed",
        text: TEXT.failed(TEXT.notStarted),
      });
    } finally {
      read.mockRestore();
    }
  });

  test.each([
    [
      "transport failure",
      (run: Awaited<ReturnType<typeof f.at>>) => {
        run.exit("Failed: transport failed.");
      },
      TEXT.interrupted,
      "failed",
    ],
    [
      "terminal answer",
      (run: Awaited<ReturnType<typeof f.at>>) => {
        run.end(answered("SAVED TERMINAL ANSWER"));
      },
      "SAVED TERMINAL ANSWER",
      "idle",
    ],
  ] as const)(
    "recovery after a transcript read failure settles a %s",
    async (_kind, end, text, state) => {
      const p = await f.open();
      await p.call("spawn", task);
      const a = await f.at(0);
      a.start();
      const read = vi.spyOn(childSessions, "readRun").mockImplementationOnce(() => {
        throw new Error("transient transcript read failure");
      });
      try {
        end(a);
        await turn();
        expect(read).toHaveBeenCalledOnce();
        expect(p.notifications).toContainEqual(
          expect.stringContaining("transient transcript read failure"),
        );
        await p.emit("session_shutdown", quit);
        const resumed = await f.open("resume");
        await expect(resumed.call("answer", { name: "A" })).resolves.toStrictEqual({ state, text });
        await vi.waitFor(() => {
          expect(
            resumed.reports.map(({ message }) => message.content.split("\n").at(-1)),
          ).toStrictEqual([text]);
        });
      } finally {
        read.mockRestore();
      }
    },
  );

  test("a status exception after a successful save does not cancel the waiting send", async () => {
    const notified = vi.fn<(message: string, level?: string) => void>();
    const status = vi.fn<(key: string, text: string | undefined) => void>();
    const p = await f.open("startup", f.s, { setStatus: status, notify: notified });
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    status.mockImplementationOnce(() => {
      throw new Error("status callback failed");
    });
    const heard = vi.fn<(result: unknown) => void>();
    const waiting = p.call("send", { to: "A", message: "WAIT THROUGH STATUS", wait: true });
    void waiting.then(heard, heard);
    await turn();
    a.take();
    a.end(answered("SAVED ANSWER"));
    await vi.waitFor(() => {
      expect(heard).toHaveBeenCalledExactlyOnceWith({ text: "SAVED ANSWER" });
    });
    await expect(waiting).resolves.toStrictEqual({ text: "SAVED ANSWER" });
    expect(notified).toHaveBeenCalledWith("Error: status callback failed", "error");
  });

  test("an asynchronous no-PID launcher error fails the waiting first task", async () => {
    await f.close();
    const started = vi.fn<(pid: number | undefined) => void>();
    f = fixture((input) =>
      startChild(new URL("../index.ts", import.meta.url), input, (_executable, args, options) => {
        const child = spawn(
          join(dirname(input.agent.sessionFile), "no-such-program"),
          args,
          options,
        );
        child.once("error", () => {
          started(child.pid);
        });
        return child;
      }),
    );
    const p = await f.open();
    const heard = vi.fn<(result: unknown) => void>();
    const waiting = p.call("spawn", { ...task, once: true }).then(heard);
    await vi.waitFor(() => {
      expect(started).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(heard).toHaveBeenCalledExactlyOnceWith({ error: TEXT.failed(TEXT.notStarted) });
    });
    await waiting;
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("two failed stops preserve the acknowledged first-task failure and hold only unread work", async () => {
    const p = await f.open();
    const waiting = p.call("spawn", { ...task, wait: true });
    const a = await f.at(0);
    await p.call("send", { to: "A", message: "unread" });
    f.failSaves(() => true);
    a.exit("Failed: prompt rejected.");
    await vi.waitFor(() => {
      expect(p.notifications).toHaveLength(1);
    });
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
    f.failSaves(() => false);
    await expect(
      Promise.race([
        waiting,
        vi
          .waitFor(
            () => {
              expect(f.read().agents[0]?.run).toBeNull();
            },
            { timeout: 2000 },
          )
          .then(() => "saved without resolving waiter"),
      ]),
    ).resolves.toStrictEqual({ error: "Failed: prompt rejected." });
    expect(f.runs).toHaveLength(1);
    await p.call("send", { to: "A", message: "wake" });
    const next = await f.at(1);
    next.start();
    next.take();
    expect(next.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual(["unread", "wake"]);
  });

  test("quiet stop preserves a provider abort recorded before process exit", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    const path = a.input.agent.sessionFile;
    SessionManager.open(path, dirname(path)).appendCustomEntry(RUN_ENTRY, {
      run: a.input.bootstrap.run,
      state: "ended",
      outcome: { state: "stopped", text: TEXT.providerAborted, cause: "provider" },
    });
    await p.call("stop", { name: "A" });
    await expect(p.call("answer", { name: "A" })).resolves.toStrictEqual({
      state: "stopped",
      text: TEXT.providerAborted,
    });
    await vi.waitFor(() => {
      expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
        TEXT.providerAborted,
      ]);
    });
  });

  test("recovery preserves a recorded provider abort", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    const path = a.input.agent.sessionFile;
    SessionManager.open(path, dirname(path)).appendCustomEntry(RUN_ENTRY, {
      run: a.input.bootstrap.run,
      state: "ended",
      outcome: { state: "stopped", text: "The provider aborted the request.", cause: "provider" },
    });
    const q = await f.crash();
    await expect(q.call("answer", { name: "A" })).resolves.toStrictEqual({
      state: "stopped",
      text: "The provider aborted the request.",
    });
  });

  test("recovery reports an ordinary question even when the same part answered a former waiter", async () => {
    const p = await f.open();
    const waiting = p.call("spawn", { ...task, wait: true });
    const a = await f.at(0);
    a.start();
    await p.call("send", { to: "A", message: "also asked" });
    a.take();
    const path = a.input.agent.sessionFile;
    SessionManager.open(path, dirname(path)).appendCustomEntry(RUN_ENTRY, {
      run: a.input.bootstrap.run,
      state: "ended",
      outcome: answered("RECOVERED ANSWER"),
    });
    const successor = { ...f.s, entries: structuredClone(f.s.entries) };
    const q = await f.crash(successor);
    await q.call("answer", { name: "A" });
    await q.settle(true);
    expect(reportBodies(successor)).toStrictEqual([expect.stringContaining("RECOVERED ANSWER")]);
    await p.emit("session_shutdown", quit);
    await expect(waiting).resolves.toStrictEqual(aborted);
  });

  test.each([1, 2])("failed save at boundary %i does not leave a slot or caller", async (index) => {
    const p = await f.open();
    let save = 0;
    f.failSaves(() => ++save === index);
    await expect(p.call("spawn", { ...task, wait: true })).rejects.toThrow("ENOSPC");
    expect(f.runs).toHaveLength(0);
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("a failed ending save reserves the exited slot until a retry succeeds", async () => {
    const p = await f.open();
    const result = p.call("spawn", { ...task, wait: true });
    const run = await f.at(0);
    run.start();
    f.failSaves(() => true);
    run.end(answered("done"));
    await vi.waitFor(() => {
      expect(p.notifications).toHaveLength(1);
    });
    await expect(p.call("answer", { name: "A" })).resolves.toStrictEqual({ state: "working" });
    f.failSaves(() => false);
    await expect(result).resolves.toStrictEqual({ text: "done" });
    expect(f.runs).toHaveLength(1);
  });

  test("a stop-save failure stops the process, holds the cutoff at settlement, and fails the call", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const run = await f.at(0);
    await p.call("send", { to: "A", message: "held" });
    f.failSaves((text) => text.includes('"stop":"quiet"'));
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
    expect(run.live()).toBe(false);
    expect(f.read().messages.map(({ held }) => held)).toStrictEqual([true, true]);
    expect(f.runs).toHaveLength(1);
    await expect(p.call("answer", { name: "A" })).resolves.toMatchObject({ state: "stopped" });
  });

  test("stop does not erase an already exited child's failure when the ending save is retried", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    f.failSaves(() => true);
    a.exit("Failed: child exited before taking the task.");
    await vi.waitFor(() => {
      expect(p.notifications).toHaveLength(1);
    });
    f.failSaves(() => false);
    await p.call("stop", { name: "A" });
    await vi.waitFor(() => {
      expect(reportBodies(f.s)).toStrictEqual([
        `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="failed"/>\nFailed: child exited before taking the task.`,
      ]);
    });
  });

  test("a transport failure that was never saved is an interruption after a crash", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    f.failSaves(() => true);
    a.exit("Failed: child exited before taking the task.");
    await vi.waitFor(() => {
      expect(p.notifications).toHaveLength(1);
    });
    f.failSaves(() => false);
    const recovered = await f.crash();
    await vi.waitFor(() => {
      expect(recovered.reports.map(({ message }) => message.content)).toStrictEqual([
        `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="failed"/>\n${TEXT.interrupted}`,
      ]);
    });
  });

  test("a turn boundary retries a transient recovery save before placing pending reports", async () => {
    f.s.autoDeliver = false;
    const p = await f.open();
    await p.call("spawn", task);
    const a = await f.at(0);
    a.start();
    a.end(answered("PENDING ON REOPEN"));
    await vi.waitFor(() => {
      expect(p.reports).toHaveLength(1);
    });
    await p.emit("session_shutdown", quit);
    let saves = 0;
    f.failSaves(() => ++saves === 1);
    f.s.autoDeliver = true;
    const resumed = await f.open("resume");
    await resumed.settle(false);
    expect(reportBodies(f.s)).toStrictEqual([
      `<sender kind="subagent" conversation="${a.input.agent.conversation}" name="A" outcome="answered"/>\nPENDING ON REOPEN`,
    ]);
  });

  test("a staged model whose save fails cannot run another step on the rejected model", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const old = await f.at(0);
    old.start();
    f.failSaves((content) => content.includes('"model":"two"'));
    await expect(p.call("update", { name: "A", model: second })).rejects.toThrow("ENOSPC");
    old.modelStep();
    expect(transcriptText(old)).not.toContain("model step: two");
    await p.call("send", { to: "A", message: "after failure" });
    const next = await f.at(1);
    next.start();
    next.modelStep();
    expect(transcriptText(next)).toContain("model step: one");
  });

  test("a refused startup batch tells every caller and archives its one-shot", async () => {
    const p = await f.open();
    const waiter = p.call("spawn", { ...task, once: true });
    const old = await f.at(0);
    await p.call("send", { to: "A", message: "queued one" });
    await p.call("send", { to: "A", message: "queued two" });
    old.exit(TEXT.batchRefused);
    await expect(waiter).resolves.toStrictEqual({ error: TEXT.batchRefused });
    expect(transcriptText(old)).not.toContain('"role":"user"');
    await vi.waitFor(() => {
      expect(p.reports.map(({ message }) => message.content.split("\n").at(-1))).toStrictEqual([
        TEXT.archivedBeforeReading,
        TEXT.archivedBeforeReading,
      ]);
    });
    await expect(p.call("list", {})).resolves.toMatchObject({ agents: [] });
    expect(f.runs).toHaveLength(1);
  });

  test("close still exits the child when stop and ending could not be saved", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    f.failSaves(() => true);
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("ENOSPC");
    await p.emit("session_shutdown", quit);
    expect(child.live()).toBe(false);
    f.failSaves(() => false);
    const resumed = await f.open("resume");
    await expect(resumed.call("answer", { name: "A" })).resolves.toMatchObject({ state: "failed" });
  });
});
