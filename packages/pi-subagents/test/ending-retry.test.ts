import { rejects } from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { childSessions } from "../child-session.ts";
import { TEXT } from "../contract.ts";
import { answered, second, turn } from "./fixtures/coordinator-host.ts";
import { fixture, transcriptText } from "./fixtures/run-store.ts";
import { transcriptChild } from "./fixtures/transcript-child.ts";

type Fixture = ReturnType<typeof fixture>;
type Parent = Awaited<ReturnType<Fixture["open"]>>;
type Run = Awaited<ReturnType<Fixture["at"]>>;

async function runningPair(f: Fixture) {
  const parent = await f.open();
  await parent.call("spawn", { name: "A", task: "a" });
  const a = await f.at(0);
  a.start();
  await parent.call("spawn", { name: "B", task: "b" });
  const b = await f.at(1);
  b.start();
  return { parent, a, b };
}

async function pair(f: Fixture) {
  const { parent, a, b } = await runningPair(f);
  await a.input.onRequest(
    { action: "send", args: { to: "B", message: "QUESTION FOR B" } },
    new AbortController().signal,
  );
  b.take();
  return { parent, a, b };
}

async function twoReportSources(f: Fixture) {
  const { parent, a, b } = await pair(f);
  await parent.call("spawn", { name: "C", task: "c" });
  const c = await f.at(2);
  c.start();
  await a.input.onRequest(
    { action: "send", args: { to: "C", message: "QUESTION FOR C" } },
    new AbortController().signal,
  );
  c.take();
  a.end(answered("A IDLE"));
  await turn();
  return { parent, a, b, c };
}

async function reportFirstLaunchFailed(f: Fixture) {
  const { parent, a, b, c } = await twoReportSources(f);
  f.s.withoutFirstModel = true;
  const reject = vi
    .fn<(contents: string) => boolean>()
    .mockReturnValueOnce(false)
    .mockReturnValue(true);
  f.failSaves(reject);
  b.end(answered("FIRST REPORT"));
  await endingSaveFailed(f, parent);
  expect(reject).toHaveBeenCalledTimes(2);
  expect(f.runs).toHaveLength(3);
  return { parent, a, c };
}

function boundRelocations(f: Fixture, limit: number) {
  const relocate = childSessions.relocate;
  let attempts = 0;
  return vi.spyOn(childSessions, "relocate").mockImplementation(async (...args) => {
    if (++attempts === limit) {
      f.failSaves(fail);
    }
    return relocate(...args);
  });
}

async function restore(parent: Parent, a: Run) {
  vi.spyOn(await import("../view.ts"), "showSubagents").mockImplementationOnce(
    async (_ui, controls) => {
      controls.restoreFromView(a.input.agent.conversation);
    },
  );
  await parent.command();
}

const refusedPrompt = TEXT.failed("child Pi did not accept the prompt");
const fail = () => true;
const allow = () => false;
const retry = async () => vi.advanceTimersByTimeAsync(1000);
const heard = () => vi.fn<(result: unknown) => void>();
const recoverAgain = async () => vi.advanceTimersByTimeAsync(2500);
const reportsAbout = (parent: Parent, run: Run) =>
  parent.reports
    .map(({ message }) => message.content)
    .filter((text) => text.includes(run.input.agent.conversation));

async function endingSaveFailed(f: Fixture, parent: Parent) {
  await turn();
  expect(parent.notifications).toContainEqual(expect.stringContaining("ENOSPC"));
  f.failSaves(allow);
}

function failRead(): never {
  throw new Error("synthetic read failure");
}

function hide(file: string, foreign: Buffer | undefined) {
  const aside = `${file}.aside`;
  renameSync(file, aside);
  if (foreign !== undefined) {
    writeFileSync(file, foreign);
  }
  return () => {
    renameSync(aside, file);
  };
}

function heldReports(f: Fixture, a: Run) {
  return f
    .read()
    .messages.filter(
      ({ to, held }) => to.conversation === a.input.agent.conversation && held === true,
    )
    .map(({ text }) => text);
}

function faultOnStat(f: Fixture, match: (path: string) => boolean, message: string) {
  const fault = vi.fn<() => void>().mockImplementationOnce(() => {
    throw new Error(message);
  });
  f.inspectStat((path) => {
    if (match(path)) {
      fault();
    }
  });
  return fault;
}

const wait = async (from: Run, to: string, message: string) =>
  from.input.onRequest(
    { action: "send", args: { to, message, wait: true } },
    new AbortController().signal,
  );

async function mutualWait(f: Fixture) {
  const { parent, a, b } = await runningPair(f);
  const fromA = heard();
  const fromB = heard();
  void wait(a, "B", "A WAITS").then(fromA);
  const waiting = wait(b, "A", "B WAITS");
  void waiting.then(fromB);
  return { parent, fromA, fromB, waiting };
}

let f: Fixture;

describe("settlement of an exited run", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    f = fixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await f.close();
  });

  test.each([
    ["without Stop", async (_parent: Parent): Promise<void> => undefined],
    [
      "with a late Stop whose save fails",
      async (parent: Parent) => {
        await rejects(parent.call("stop", { name: "A" }), /ENOSPC/u);
      },
    ],
  ] as const)(
    "a question sent after a report-first launch failure starts fresh %s",
    async (_label, stop) => {
      const { parent, a, b } = await pair(f);
      a.end(answered("A IDLE"));
      await turn();
      f.s.withoutFirstModel = true;
      const reject = vi
        .fn<(contents: string) => boolean>()
        .mockReturnValueOnce(false)
        .mockReturnValue(true);
      f.failSaves(reject);
      b.end(answered("UNREAD REPORT"));
      await turn();
      expect(reject).toHaveBeenCalledTimes(2);
      expect(parent.notifications).toContainEqual(expect.stringContaining("ENOSPC"));
      expect(f.runs).toHaveLength(2);
      await stop(parent);
      f.failSaves(allow);
      await parent.call("update", { name: "A", model: second });
      const result = heard();
      const waiting = parent.call("send", { to: "A", message: "LATE QUESTION", wait: true });
      void waiting.then(result);
      await turn();
      await retry();
      expect(result.mock.calls).toStrictEqual([]);
      const next = await f.at(2);
      expect(next.input.agent.model).toStrictEqual(second);
      expect(next.input.first).toContain("UNREAD REPORT");
      expect(next.input.first).not.toContain("LATE QUESTION");
      next.start();
      next.take();
      expect(next.taken[0]).toStrictEqual([
        expect.stringContaining("UNREAD REPORT"),
        expect.stringContaining("LATE QUESTION"),
      ]);
      next.end(answered("NEW MODEL ANSWER"));
      await expect(waiting).resolves.toStrictEqual({ text: "NEW MODEL ANSWER" });
    },
  );

  test("a late sibling report wakes the active helper after a failed report-first launch", async () => {
    const { parent, c } = await reportFirstLaunchFailed(f);
    await parent.call("update", { name: "A", model: second });
    c.end(answered("LATE REPORT"));
    await turn();
    expect(f.runs).toHaveLength(3);
    await retry();
    expect(f.runs).toHaveLength(4);
    const next = await f.at(3);
    next.start();
    next.take();
    expect(next.input.first).toContain("FIRST REPORT");
    expect(next.taken[0]).toStrictEqual([
      expect.stringContaining("FIRST REPORT"),
      expect.stringContaining("LATE REPORT"),
    ]);
  });

  test("a late sibling report wakes a new run after a report-first run fails to start", async () => {
    const { parent, b, c } = await twoReportSources(f);
    b.end(answered("FIRST REPORT"));
    const reader = await f.at(3);
    f.failSaves(fail);
    reader.exit("Failed: starting batch was not acknowledged");
    await endingSaveFailed(f, parent);
    c.end(answered("LATE REPORT"));
    await turn();
    expect(f.runs).toHaveLength(4);
    await retry();
    expect(f.runs).toHaveLength(5);
    const next = await f.at(4);
    next.start();
    next.take();
    expect(next.taken[0]).toStrictEqual([
      expect.stringContaining("FIRST REPORT"),
      expect.stringContaining("LATE REPORT"),
    ]);
  });

  test.each([
    [
      "a late Archive and Restore",
      async (parent: Parent, a: Run) => {
        await parent.call("stop", { name: "A", archive: true });
        await restore(parent, a);
        return parent;
      },
    ],
    [
      "reopening before retry",
      async (_parent: Parent, _a: Run) => {
        const reopened = await f.crash();
        await reopened.call("list", {});
        return reopened;
      },
    ],
  ] as const)("the late report stays held after %s", async (_kind, transition) => {
    const { parent, a, c } = await reportFirstLaunchFailed(f);
    await parent.call("update", { name: "A", model: second });
    c.end(answered("LATE REPORT"));
    await turn();
    const owner = await transition(parent, a);
    expect(f.runs).toHaveLength(3);
    expect(heldReports(f, a)).toStrictEqual([
      expect.stringContaining("FIRST REPORT"),
      expect.stringContaining("LATE REPORT"),
    ]);
    await owner.call("send", { to: "A", message: "EXPLICIT WAKE" });
    const next = await f.at(3);
    next.start();
    next.take();
    expect(next.taken[0]).toStrictEqual([
      expect.stringContaining("FIRST REPORT"),
      expect.stringContaining("LATE REPORT"),
      expect.stringContaining("EXPLICIT WAKE"),
    ]);
  });

  test("a second failed launch holds both reports and needs a new arrival to try again", async () => {
    const { a, c } = await reportFirstLaunchFailed(f);
    const launches = boundRelocations(f, 2);
    c.end(answered("LATE REPORT"));
    await turn();
    await retry();
    expect(launches).toHaveBeenCalledOnce();
    expect(f.runs).toHaveLength(3);
    expect(f.read().agents[0]?.run).toBeNull();
    expect(heldReports(f, a)).toStrictEqual([
      expect.stringContaining("FIRST REPORT"),
      expect.stringContaining("LATE REPORT"),
    ]);
  });

  test("Restore before a failed archived ending is retried does not wake an unread report", async () => {
    const { parent, a, b } = await pair(f);
    b.end(answered("UNREAD REPORT"));
    await turn();
    expect(a.held.map(({ text }) => text)).toStrictEqual([
      expect.stringContaining("UNREAD REPORT"),
    ]);
    a.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await turn();
    expect(f.read().agents[0]?.archived).toBe(true);
    f.failSaves(fail);
    a.ungate();
    await stopping;
    await endingSaveFailed(f, parent);
    await restore(parent, a);
    await retry();
    expect(f.runs).toHaveLength(2);
    await parent.call("send", { to: "A", message: "EXPLICIT WAKE" });
    const next = await f.at(2);
    expect(next.input.first).toContain("UNREAD REPORT");
  });

  test.each([
    [
      "before Archive",
      async (b: Run): Promise<void> => {
        b.end(answered("UNREAD REPORT"));
        await turn();
      },
      async (_b: Run): Promise<void> => undefined,
    ],
    [
      "during archived shutdown",
      async (_b: Run): Promise<void> => undefined,
      async (b: Run): Promise<void> => {
        b.end(answered("UNREAD REPORT"));
        await turn();
      },
    ],
  ] as const)(
    "Restore during slow shutdown does not wake a report that arrived %s",
    async (_label, before, after) => {
      const { parent, a, b } = await pair(f);
      await before(b);
      a.hold();
      const stopping = parent.call("stop", { name: "A", archive: true });
      await turn();
      expect(f.read().agents[0]?.archived).toBe(true);
      await after(b);
      await restore(parent, a);
      expect(a.live()).toBe(true);
      a.ungate();
      await stopping;
      await turn();
      expect(f.runs).toHaveLength(2);
      await parent.call("send", { to: "A", message: "EXPLICIT WAKE" });
      const next = await f.at(2);
      expect(next.input.first).toContain("UNREAD REPORT");
    },
  );

  test("an archived run can still discharge a report it already took", async () => {
    const { parent, a, b } = await pair(f);
    b.end(answered("TAKEN REPORT"));
    await turn();
    a.take();
    a.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await turn();
    await restore(parent, a);
    a.ungate();
    await stopping;
    expect(f.runs).toHaveLength(2);
    await parent.call("send", { to: "A", message: "EXPLICIT WAKE" });
    const next = await f.at(2);
    next.start();
    next.take();
    expect(next.input.first).toContain("EXPLICIT WAKE");
    expect(transcriptText(next).split("TAKEN REPORT")).toHaveLength(2);
  });

  test.each([
    ["moved away", (_b: Run): undefined => undefined],
    ["replaced by another conversation", (b: Run) => readFileSync(b.input.agent.sessionFile)],
  ] as const)(
    "a saved transcript answer survives a retry with its file %s",
    async (_label, replacement) => {
      const parent = await f.open();
      await parent.call("spawn", { name: "B", task: "foreign transcript" });
      const b = await f.at(0);
      const waiting = parent.call("spawn", { name: "A", task: "wait here", wait: true });
      const a = await f.at(1);
      a.start();
      const read = vi.spyOn(childSessions, "readRun");
      f.failSaves(fail);
      a.end(answered("ORIGINAL ANSWER"));
      await endingSaveFailed(f, parent);
      expect(read).toHaveReturnedWith(
        expect.objectContaining({ ended: true, outcomes: [answered("ORIGINAL ANSWER")] }),
      );
      hide(a.input.agent.sessionFile, replacement(b));
      await retry();
      await expect(waiting).resolves.toStrictEqual({ text: "ORIGINAL ANSWER" });
      expect(read).toHaveBeenCalledOnce();
      await expect(parent.call("answer", { name: "A" })).resolves.toStrictEqual({
        state: "idle",
        text: "ORIGINAL ANSWER",
      });
    },
  );

  test.each([
    ["moved away", (_b: Run): undefined => undefined],
    ["replaced by another conversation", (b: Run) => readFileSync(b.input.agent.sessionFile)],
  ] as const)(
    "taken questions keep their answer when a transcript %s returns before the save retry",
    async (_label, replacement) => {
      const parent = await f.open();
      await parent.call("spawn", { name: "B", task: "foreign transcript" });
      const b = await f.at(0);
      const first = parent.call("spawn", { name: "A", task: "first", wait: true });
      const a = await f.at(1);
      a.start();
      const followUp = parent.call("send", { to: "A", message: "SECOND", wait: true });
      await turn();
      a.take();
      f.failSaves(fail);
      a.end(answered("ONE ANSWER"));
      const putBack = hide(a.input.agent.sessionFile, replacement(b));
      await endingSaveFailed(f, parent);
      putBack();
      await retry();
      await expect(first).resolves.toStrictEqual({ text: "ONE ANSWER" });
      await expect(followUp).resolves.toStrictEqual({ text: "ONE ANSWER" });
      expect(f.runs).toHaveLength(2);
      expect(f.read().messages.map(({ to }) => to.conversation)).toStrictEqual([
        b.input.agent.conversation,
      ]);
    },
  );

  test("an answer is still reported when the first save on reopening fails", async () => {
    const { a, parent } = await runningPair(f);
    f.failSaves(fail);
    a.end(answered("READ ON REOPENING"));
    await turn();
    await parent.emit("session_shutdown", { reason: "quit" });
    const reopened = await f.open("resume");
    await endingSaveFailed(f, reopened);
    await recoverAgain();
    expect(f.read().agents[0]?.latestOutcome).toStrictEqual(answered("READ ON REOPENING"));
    expect(reportsAbout(reopened, a)).toStrictEqual([expect.stringContaining("READ ON REOPENING")]);
  });

  test.each([
    ["had already failed", refusedPrompt],
    ["was running", undefined],
  ])("closing the parent interrupts a helper that %s", async (_label, reason) => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.hold();
    const closed = parent.emit("session_shutdown", { reason: "quit" });
    await turn();
    a.exit(reason);
    a.ungate();
    await closed;
    const reopened = await f.open("resume");
    await vi.advanceTimersByTimeAsync(10);
    expect(f.read().agents[0]?.latestOutcome).toStrictEqual({
      state: "failed",
      text: TEXT.interrupted,
    });
    expect(reportsAbout(reopened, a)).toStrictEqual([expect.stringContaining(TEXT.interrupted)]);
  });

  test("a question held by a saved Stop stays held when the parent closes", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.hold();
    const stopping = parent.call("stop", { name: "A" });
    await turn();
    expect(f.read().agents[0]?.run?.stop).toBe("quiet");
    const closed = parent.emit("session_shutdown", { reason: "quit" });
    await turn();
    a.exit(refusedPrompt);
    a.ungate();
    await Promise.all([stopping, closed]);
    const reopened = await f.open("resume");
    await vi.advanceTimersByTimeAsync(10);
    expect(
      f.read().messages.filter(({ to }) => to.conversation === a.input.agent.conversation),
    ).toStrictEqual([expect.objectContaining({ held: true })]);
    expect(reportsAbout(reopened, a)).toStrictEqual([]);
  });

  test("recovery reads again when the helper had not ended at the failed attempt", async () => {
    const { a, parent } = await runningPair(f);
    await parent.emit("session_shutdown", { reason: "quit" });
    f.failSaves(fail);
    const reopened = await f.open("resume");
    await endingSaveFailed(f, reopened);
    a.end(answered("WRITTEN LATE"));
    await recoverAgain();
    expect(f.read().agents[0]?.latestOutcome).toStrictEqual(answered("WRITTEN LATE"));
    expect(reportsAbout(reopened, a)).toStrictEqual([expect.stringContaining("WRITTEN LATE")]);
  });

  test("a taken first report does not reappear after retry with the transcript replaced", async () => {
    const { parent, a, b } = await pair(f);
    a.end(answered("A IDLE"));
    b.end(answered("TAKEN REPORT"));
    const reader = await f.at(2);
    reader.start();
    const waiting = parent.call("send", { to: "A", message: "ALSO TAKEN", wait: true });
    await turn();
    reader.take();
    f.failSaves(fail);
    reader.end(answered("READER ANSWER"));
    await endingSaveFailed(f, parent);
    const putBack = hide(reader.input.agent.sessionFile, readFileSync(b.input.agent.sessionFile));
    await retry();
    putBack();
    await parent.call("send", { to: "A", message: "EXPLICIT WAKE" });
    const next = await f.at(3);
    next.start();
    next.take();
    expect(transcriptText(next).split("TAKEN REPORT")).toHaveLength(2);
    await expect(waiting).resolves.toStrictEqual({ text: "READER ANSWER" });
  });

  test("a failed identity read during claim releases the lock for another parent", async () => {
    const parent = await f.open();
    mkdirSync(dirname(f.saved), { recursive: true });
    writeFileSync(
      f.saved,
      JSON.stringify({ version: 1, owner: f.s.owner, agents: [], messages: [] }),
    );
    const fault = faultOnStat(
      f,
      (path) => path === `${f.saved}.lock`,
      "synthetic claim metadata failure",
    );
    await expect(parent.call("list", {})).rejects.toThrow("synthetic claim metadata failure");
    expect(fault).toHaveBeenCalledOnce();
    f.inspectStat();
    const other = await f.open();
    await expect(other.call("list", {})).resolves.toMatchObject({ agents: [] });
  });

  test("a foreign transcript on the first read leaves the transport failure visible", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "B", task: "foreign transcript" });
    const b = await f.at(0);
    b.start();
    b.end(answered("FOREIGN ANSWER"));
    const waiting = parent.call("spawn", { name: "A", task: "wait here", wait: true });
    const a = await f.at(1);
    a.start();
    hide(a.input.agent.sessionFile, readFileSync(b.input.agent.sessionFile));
    a.exit("Failed: transport failure");
    await expect(waiting).resolves.toStrictEqual({ error: "Failed: transport failure" });
  });

  test("Archive withdrawal wins over attributing a failed report’s outcome", async () => {
    const { parent, a, b } = await pair(f);
    a.end(answered("A IDLE"));
    b.end(answered("UNREAD REPORT"));
    const reader = await f.at(2);
    reader.hold();
    const waiting = parent.call("send", { to: "A", message: "WITHDRAW ME", wait: true });
    const stopping = parent.call("stop", { name: "A", archive: true });
    await turn();
    expect(f.read().messages).toContainEqual(expect.objectContaining({ withdrawn: true }));
    await restore(parent, reader);
    reader.exit("Failed: old transport failure");
    reader.ungate();
    await stopping;
    await expect(waiting).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    expect(f.runs).toHaveLength(3);
  });

  test("recovery interrupts an untaken question behind a first-report failure", async () => {
    const { parent, a, b } = await pair(f);
    a.end(answered("A IDLE"));
    b.end(answered("UNREAD REPORT"));
    const reader = await f.at(2);
    await parent.call("send", { to: "A", message: "NOT TAKEN" });
    const question = f.read().messages.find(({ text }) => text.endsWith("NOT TAKEN"));
    expect.assert(question !== undefined);
    f.failSaves(fail);
    reader.exit("Failed: old transport failure");
    await endingSaveFailed(f, parent);
    const reopened = await f.crash();
    await reopened.call("list", {});
    const report = f.read().messages.find(({ id }) => id === `report:${question.id}`);
    expect(report?.text).toContain(TEXT.interrupted);
  });

  test("if the lock check fails the ending is still pending", async () => {
    const parent = await f.open();
    const waiting = parent.call("spawn", { name: "A", task: "wait here", wait: true });
    const a = await f.at(0);
    a.start();
    const result = heard();
    void waiting.then(result);
    const fault = faultOnStat(
      f,
      (path) => path === `${f.saved}.lock`,
      "synthetic lock metadata failure",
    );
    a.end(answered("RETRY ANSWER"));
    await turn();
    expect(fault).toHaveBeenCalledOnce();
    expect(result.mock.calls).toStrictEqual([]);
    expect(f.read().agents[0]?.latestOutcome).toBeNull();
    expect(f.read().messages).toHaveLength(1);
    await retry();
    await expect(waiting).resolves.toStrictEqual({ text: "RETRY ANSWER" });
  });

  test("a failed model save after the staged child exits does not Stop the queued question", async () => {
    const spawned = Promise.withResolvers<ReturnType<typeof transcriptChild>>();
    const stageStarted = Promise.withResolvers<undefined>();
    const stageRelease = Promise.withResolvers<undefined>();
    const nextLaunch = Promise.withResolvers<ReturnType<typeof transcriptChild>>();
    const start = vi
      .fn<(input: Run["input"]) => Run["run"]>()
      .mockImplementationOnce((input) => {
        const a = transcriptChild(input);
        spawned.resolve(a);
        return {
          ...a.run,
          async setModel() {
            stageStarted.resolve(undefined);
            await stageRelease.promise;
          },
        };
      })
      .mockImplementationOnce((input) => {
        const next = transcriptChild(input);
        nextLaunch.resolve(next);
        return next.run;
      });
    await f.close();
    f = fixture(start);
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await spawned.promise;
    a.start();
    const updating = parent.call("update", { name: "A", model: second });
    await stageStarted.promise;
    const waiting = parent.call("send", { to: "A", message: "QUEUE ME", wait: true });
    await turn();
    f.failSaves(fail);
    a.end(answered("A FINISHED"));
    await turn();
    expect(parent.notifications).toContainEqual(expect.stringContaining("ENOSPC"));
    stageRelease.resolve(undefined);
    await expect(updating).rejects.toThrow("ENOSPC");
    f.failSaves(allow);
    await retry();
    expect(start).toHaveBeenCalledTimes(2);
    const next = await nextLaunch.promise;
    expect(next.input.first).toContain("QUEUE ME");
    next.start();
    next.end(answered("QUEUED ANSWER"));
    await expect(waiting).resolves.toStrictEqual({ text: "QUEUED ANSWER" });
  });

  test("a late Stop refused by a transcript read keeps exactly its cutoff", async () => {
    const p = await f.open();
    const once = p.call("spawn", { name: "A", task: "a", once: true });
    const a = await f.at(0);
    a.start();
    const covered = p.call("send", { to: "A", message: "COVERED", wait: true });
    const received = heard();
    void covered.then(received);
    const id = f.read().messages.at(-1)?.id;
    const read = vi
      .spyOn(childSessions, "readRun")
      .mockImplementationOnce(failRead)
      .mockImplementationOnce(failRead);
    a.end(answered("ONE-SHOT ANSWER"));
    await turn();
    expect(read).toHaveBeenCalledOnce();
    await expect(p.call("stop", { name: "A" })).rejects.toThrow("synthetic read failure");
    expect(read).toHaveBeenCalledTimes(2);
    const late = p.call("send", { to: "A", message: "AFTER CUTOFF", wait: true });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(once).resolves.toStrictEqual({ text: "ONE-SHOT ANSWER" });
    await expect(late).resolves.toStrictEqual({ error: TEXT.archivedBeforeReading });
    expect(received).not.toHaveBeenCalled();
    expect(f.read().messages).toMatchObject([{ id, held: true, answer: "wait" }]);
    await p.call("send", { to: "A", message: "WAKE" });
    const next = await f.at(1);
    next.start();
    next.take();
    expect(next.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
      "COVERED",
      "WAKE",
    ]);
    next.end(answered("COVERED ANSWER"));
    await expect(covered).resolves.toStrictEqual({ text: "COVERED ANSWER" });
  });

  test("a model update while an exited child is reserved is for the next process", async () => {
    const spawned = Promise.withResolvers<ReturnType<typeof transcriptChild>>();
    const stage = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("process has exited"));
    const first = (input: Parameters<typeof transcriptChild>[0]) => {
      const a = transcriptChild(input);
      spawned.resolve(a);
      return { ...a.run, setModel: stage };
    };
    await f.close();
    f = fixture(first);
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await spawned.promise;
    a.start();
    f.failSaves(fail);
    a.end(answered("A FINISHED"));
    await endingSaveFailed(f, parent);
    await expect(parent.call("update", { name: "A", model: second })).resolves.toMatchObject({
      updated: true,
    });
    expect(stage).not.toHaveBeenCalled();
    await retry();
    expect(f.read().agents[0]?.model).toStrictEqual(second);
  });
});

describe("mutually waiting helpers", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test("Archive releases the other helper’s wait with an error", async () => {
    const { parent, fromA, fromB, waiting } = await mutualWait(f);
    expect(fromA.mock.calls).toStrictEqual([]);
    expect(fromB.mock.calls).toStrictEqual([]);
    await expect(parent.call("list", {})).resolves.toMatchObject({
      agents: [
        { name: "A", state: "working" },
        { name: "B", state: "working" },
      ],
    });
    await parent.call("stop", { name: "A", archive: true });
    await expect(waiting).resolves.toStrictEqual({
      action: "send",
      answer: { error: TEXT.endedWithoutAnswer("aborted") },
    });
  });

  test("Stop alone holds the wait, but new input wakes a run that can answer it", async () => {
    const { parent, fromA, fromB, waiting } = await mutualWait(f);
    await parent.call("stop", { name: "A" });
    expect(fromA.mock.calls).toStrictEqual([]);
    expect(fromB.mock.calls).toStrictEqual([]);
    expect(f.runs).toHaveLength(2);
    await parent.call("send", { to: "A", message: "WAKE" });
    const next = await f.at(2);
    next.start();
    next.take();
    expect(next.taken[0]).toStrictEqual([
      expect.stringContaining("B WAITS"),
      expect.stringContaining("WAKE"),
    ]);
    next.end(answered("A ANSWERS B"));
    await expect(waiting).resolves.toStrictEqual({
      action: "send",
      answer: { text: "A ANSWERS B" },
    });
  });
});
