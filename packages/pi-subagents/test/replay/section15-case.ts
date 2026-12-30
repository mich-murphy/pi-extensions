import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { TEXT } from "../../contract.ts";
import { turn } from "../fixtures/coordinator-host.ts";
import {
  deliveryDefects,
  expectedReportText,
  savedQuestionDefects,
} from "../fixtures/delivery-oracle.ts";
import type { Disposition, Sent } from "../fixtures/delivery-oracle.ts";
import { recoverTakenReport } from "./report-recovery.ts";
import type { ReportRecovery } from "./report-recovery.ts";
import {
  differs,
  exitedSteerDefects,
  heldTranscriptDefects,
  pendingDefects,
  progressDefects,
  reportLoopDefects,
  stopPolicyDefects,
} from "./run-observation.ts";
import { advance, answer, nextTimer, withBoard } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";
import { restoreDefects, runSchedule } from "./section15-schedule.ts";
import type { scheduleKinds } from "./section15-schedule.ts";
import { recordEnding } from "./settlement-case.ts";

export type Section15 =
  | ReportRecovery
  | {
      kind: "overlap";
      reverse: boolean;
      stagger: number;
      retry: boolean;
      reopen: boolean;
      reportWake?: boolean;
      stopAgain?: boolean;
      schedule?: ReadonlyArray<(typeof scheduleKinds)[number]>;
    }
  | {
      kind: "progress";
      fault: "wrong" | "missing" | "read-once" | "none";
      waiters: number;
      cycles?: number;
    }
  | {
      kind: "known-failure";
      transport: "before-ack" | "launcher-throws" | "async-no-pid";
      retry: boolean;
    }
  | { kind: "name"; restore: "none" | "saved" | "failed"; late?: boolean }
  | { kind: "exited"; retries: number; reopen: boolean }
  | { kind: "stops"; first: "quiet" | "user"; failSecond: boolean; wake: boolean }
  | { kind: "notification"; during: "send" | "settlement" };
type Case<K extends Section15["kind"]> = Extract<Section15, { kind: K }>;
type Result = { defects: Array<string>; policy: Array<string>; operations: Record<string, number> };
const scored = (
  defects: Array<string>,
  operations: Result["operations"],
  policy: Array<string> = [],
): Result => ({ defects, policy, operations });
const reportId = ({ id }: { id: string }) => `report:${id}`;
const ids = (b: Board, handle: string) => b.inspect(handle).map(({ id }) => id);
const saved = (b: Board) => new Map(b.f.saved().messages.map((message) => [message.id, message]));
const reportQueue = (b: Board, handle: string) =>
  b.f
    .saved()
    .messages.filter(
      ({ to, answer: mode }) => to.conversation === b.agent(handle).conversation && mode === "none",
    );
const passiveDefects = (b: Board) =>
  b.f.writes.map(({ entry }) => `${entry.id}: report written without a run`);
const launchFailure = { state: "failed", text: TEXT.failed(TEXT.notStarted) } as const;

async function askTwo(b: Board, once: boolean) {
  const task = await b.spawn("A", { once });
  await b.spawn("B");
  await b.spawn("C");
  b.begin("A");
  const r = await b.send("B", false, "A");
  const s = await b.send("C", false, "A");
  return { task, r: reportId(r), s: reportId(s) };
}

function heldReports(b: Board, handle: string, expected: ReadonlyArray<string>) {
  return differs(
    `${handle}: saved held report order`,
    reportQueue(b, handle).map(({ id, held }) => ({ id, held })),
    expected.map((id) => ({ id, held: true })),
  );
}

async function finishWithRetry(b: Board, helper: string, reject: boolean) {
  b.f.rejectSaves(Number(reject));
  await b.end(helper, answer(`answer from ${helper}`));
  if (reject) {
    await nextTimer();
  }
}

async function clearingOverlap(b: Board, config: Case<"overlap">) {
  const { r, s } = await askTwo(b, false);
  const lateReport = await prepareReportWake(b, config.reportWake === true);
  assert(await b.stop("A", "quiet", true));
  const pair = [
    { helper: "B", id: r },
    { helper: "C", id: s },
  ];
  const [first, second] = config.reverse ? pair.toReversed() : pair;
  assert(first !== undefined && second !== undefined);
  b.f.failClearing(first.id);
  await finishWithRetry(b, first.helper, config.retry);
  await advance(config.stagger);
  b.f.failClearing(second.id);
  await b.end(second.helper, answer(`answer from ${second.helper}`));
  const before = b.counts("A").reserved;
  b.f.restore(b.agent("A").conversation);
  await nextTimer();
  b.begin("A")?.take();
  const early = [
    ...restoreDefects(before, b.counts("A").reserved),
    ...reportLoopDefects(b.inspect("A")),
  ];
  await nextTimer();
  const policy = [...observedHeld(b, [first.id, second.id]), ...passiveDefects(b)];
  if (config.stopAgain === true) {
    await b.stop("A");
  }
  if (lateReport !== undefined) {
    await b.stop("D");
  }
  if (config.reopen) {
    await b.f.reopen(false);
  }
  const schedule = await runSchedule(b, config.schedule ?? [], [first.id, second.id]);
  const wake = await triggerReportWake(b, lateReport);
  b.begin("A")?.take();
  return scored(
    [...early, ...reportLoopDefects(b.inspect("A"))],
    {
      clearsRejected: b.f.stats().clearFailures,
      decisionSavesRejected: b.f.stats().rejected,
      woke: 1,
      reopened: Number(config.reopen),
      reportWake: Number(lateReport !== undefined),
      stopAgain: Number(config.stopAgain === true),
      ...schedule.counts,
    },
    [
      ...policy,
      ...schedule.defects,
      ...differs("restore wake reads reports then new input", ids(b, "A").slice(1), [
        ...schedule.read,
        ...schedule.pending,
        wake,
      ]),
    ],
  );
}

function observedHeld(b: Board, expected: ReadonlyArray<string>) {
  return [...heldReports(b, "A", expected), ...heldTranscriptDefects(b.inspect("A"))];
}

async function prepareReportWake(b: Board, useReport: boolean) {
  if (!useReport) {
    return undefined;
  }
  await b.spawn("D");
  const wake = await b.send("D", false, "A");
  return reportId(wake);
}

async function triggerReportWake(b: Board, id: string | undefined) {
  if (id === undefined) {
    const wake = await b.send("A");
    return wake.id;
  }
  b.f.restore(b.agent("A").conversation);
  await b.send("D");
  await b.end("D", answer("new report wakes restored helper"));
  return id;
}

async function heldForProgress(b: Board, waiters: number) {
  await b.spawn("A");
  await b.spawn("B");
  b.begin("A");
  const r = await b.send("B", false, "A");
  await b.end("B", answer("held report"));
  const queued = [];
  for (let index = 0; index < waiters; index += 1) {
    queued.push(await b.send("A", true));
  }
  assert(await b.stop("A"));
  assert.equal(saved(b).get(reportId(r))?.held, true, "setup report was held");
  return { queued, r: reportId(r) };
}

function faultFile(b: Board, fault: Case<"progress">["fault"]) {
  const { sessionFile } = b.agent("A");
  const original = readFileSync(sessionFile);
  if (fault === "wrong") {
    writeFileSync(sessionFile, readFileSync(b.agent("B").sessionFile));
  } else if (fault === "missing") {
    rmSync(sessionFile);
  } else if (fault === "read-once") {
    b.f.failRead(sessionFile);
  }
  return () => {
    writeFileSync(sessionFile, original);
  };
}

async function driveProgress(b: Board, config: Case<"progress">, steps: number) {
  for (let index = 0; index < steps; index += 1) {
    const child = b.run("A");
    if (child?.live() === true) {
      if (config.fault === "read-once") {
        child.exit(launchFailure.text);
      } else {
        await b.end("A", answer("woken answer"));
      }
    }
    await nextTimer();
  }
}

async function progress(b: Board, config: Case<"progress">) {
  const { queued, r } = await heldForProgress(b, config.waiters);
  const outstanding = reportQueue(b, "A").length + queued.length + 1;
  const budget = b.counts("A").reserved + outstanding + (config.cycles ?? 0);
  const { conversation } = b.agent("A");
  b.f.limit(conversation, budget);
  const restore = faultFile(b, config.fault);
  try {
    const wake = await b.send("A", true);
    await driveProgress(b, config, outstanding);
    const questions = [...queued, wake].map(({ observed, text }) => ({
      text,
      pending: !observed.done,
      held: false,
    }));
    const wakeInputs = config.fault === "none" ? ids(b, "A").slice(1) : [];
    await exerciseLegitimateRuns(b, config.cycles ?? 0);
    const counts = b.counts("A");
    const defects = [
      ...progressDefects(conversation, counts, budget),
      ...pendingDefects(questions),
      ...differs("ended reservations clear", b.agent("A").run, null),
    ];
    const missingNotices = b.f.errors.filter((error) =>
      String(error).includes(TEXT.transcriptMissing("A")),
    ).length;
    const notices = config.fault === "wrong" || config.fault === "missing" ? 1 : 0;
    const expected =
      config.fault === "none" ? { text: "woken answer" } : { error: launchFailure.text };
    const answers = [...queued, wake].flatMap(({ observed, text }) =>
      differs(`${text}: answer after wake`, observed.got, expected),
    );
    const policy =
      config.fault === "none"
        ? differs("healthy wake consumes held report first", wakeInputs, [
            r,
            ...queued.map(({ id }) => id),
            wake.id,
          ])
        : heldReports(b, "A", [r]);
    return scored(
      [
        ...defects,
        ...answers,
        ...differs("missing transcript warning count", missingNotices, notices),
      ],
      {
        reservations: counts.reserved,
        relocations: counts.relocated,
        launches: counts.started,
        rejectedReads: b.f.stats().rejectedReads,
        missingNotices,
      },
      policy,
    );
  } finally {
    if (config.fault === "wrong" || config.fault === "missing") {
      restore();
    }
  }
}

async function exerciseLegitimateRuns(b: Board, count: number) {
  for (let index = 0; index < count; index += 1) {
    await b.send("A");
    await b.end("A", answer(`ordinary answer ${index}`));
  }
}

async function knownFailure(b: Board, config: Case<"known-failure">) {
  const { transport, retry } = config;
  let liveReads = 0;
  if (transport !== "before-ack") {
    b.f.setTransport(transport);
  }
  let reserved = false;
  b.f.observeIO(
    undefined,
    () => {
      liveReads += 1;
    },
    undefined,
    () => {
      if (!reserved) {
        reserved = true;
        b.f.rejectSaves(1);
      }
    },
  );
  const task = await b.spawn("A");
  if (transport === "before-ack") {
    const child = b.run("A");
    assert(child !== undefined);
    child.exit(launchFailure.text);
  }
  await turn();
  const { rejected } = b.f.stats();
  const pending = b.agent("A").run !== null;
  b.f.observeIO();
  if (retry) {
    await nextTimer();
  }
  await b.f.reopen(false);
  const { conversation, latestOutcome } = b.agent("A");
  const message: Sent = {
    text: task.text,
    id: task.id,
    from: "main",
    to: conversation,
    wait: false,
  };
  const outcome = retry ? launchFailure : ({ state: "failed", text: TEXT.interrupted } as const);
  const endings = new Map<string, Disposition>([
    [task.text, { part: "start", outcome, unread: true }],
  ]);
  return scored(
    [
      ...differs("first failure save was rejected", [rejected, pending], [1, true]),
      ...deliveryDefects([message], endings, b.inboxes()),
      ...differs("reopened latest outcome", latestOutcome, outcome),
    ],
    { rejected, reopened: 1 },
    differs(
      "a live failure reads the transcript once, unless the launcher threw",
      liveReads,
      Number(transport !== "launcher-throws"),
    ),
  );
}

async function restoreOlder(b: Board, disposition: Case<"name">["restore"]) {
  if (disposition === "none") {
    return false;
  }
  b.f.rejectSaves(Number(disposition === "failed"));
  const ok = await Promise.resolve()
    .then(
      () => {
        b.f.restore(b.agent("old").conversation);
        return true;
      },
      () => false,
    )
    .catch(() => false);
  assert.equal(ok, disposition === "saved", "restore result matches injected save");
  if (ok) {
    assert(await b.stop("old", "quiet", true));
  }
  return ok;
}

async function archiveWithCutoff(
  b: Board,
  child: NonNullable<ReturnType<Board["run"]>>,
  lateSend: boolean,
) {
  if (!lateSend) {
    recordEnding(child, answer("once done"));
    assert(await b.stop("new"));
    return [];
  }
  b.f.rejectSaves(2);
  await b.end("new", answer("once done"), false);
  assert.equal(await b.stop("new"), false);
  const late = await b.send("same", true);
  await nextTimer();
  return differs("late name message is answered before continuation", late.observed.got, {
    error:
      "Failed: the subagent finished its one-time task and was archived before reading this message.",
  });
}

async function reusedName(b: Board, config: Case<"name">) {
  await b.spawn("old", { name: "same" });
  assert(await b.stop("old", "quiet", true));
  await b.spawn("new", { name: "same", once: true });
  const child = b.begin("new");
  assert(child !== undefined);
  const held = await b.send("same", true);
  const late = await archiveWithCutoff(b, child, config.late === true);
  assert(b.agent("new").archived, "once generation archived");
  const restored = await restoreOlder(b, config.restore);
  const holder = restored ? "old" : "new";
  const other = restored ? "new" : "old";
  const wake = await b.send("same");
  const routed = saved(b).get(wake.id)?.to.conversation;
  for (const handle of ["new", "old"]) {
    if (b.run(handle)?.live() === true) {
      await b.end(handle, answer("continued"));
    }
  }
  return scored(
    [
      ...late,
      ...differs("name refers to last successful holder", routed, b.agent(holder).conversation),
      ...differs(
        "continuation delivered to that conversation",
        ids(b, holder).slice(restored ? 0 : 1),
        restored ? [wake.id] : [held.id, wake.id],
      ),
      ...differs("no continuation in other generation", ids(b, other).includes(wake.id), false),
      ...pendingDefects([
        {
          text: held.text,
          pending: !held.observed.done,
          held: restored && saved(b).get(held.id)?.held === true,
        },
      ]),
    ],
    {
      restored: Number(restored),
      failedRestore: Number(config.restore === "failed"),
      late: Number(config.late === true),
      generations: 2,
    },
  );
}

async function exitedSteering(b: Board, config: Case<"exited">) {
  const { r, s } = await askTwo(b, true);
  await b.end("B", answer("earlier report"));
  b.f.rejectSaves(2 + config.retries);
  await b.end("A", answer("once done"), false);
  assert.equal(await b.stop("A"), false);
  for (let index = 0; index < config.retries; index += 1) {
    await nextTimer();
  }
  await b.end("C", answer("later report"));
  await nextTimer();
  const badSteers = exitedSteerDefects(b.f.exitedSteers);
  const policy = [...observedHeld(b, [r, s]), ...passiveDefects(b)];
  if (config.reopen) {
    await b.f.reopen(false);
  }
  const wake = await b.send("A");
  b.begin("A")?.take();
  return scored(
    [...badSteers, ...reportLoopDefects(b.inspect("A"))],
    {
      rejected: b.f.stats().rejected,
      reopened: Number(config.reopen),
    },
    [
      ...policy,
      ...differs("held reports stay ahead of wake", ids(b, "A").slice(1), [r, s, wake.id]),
    ],
  );
}

async function endsWithStops(b: Board, config: Case<"stops">) {
  const task = await b.spawn("A");
  const child = b.begin("A");
  assert(child !== undefined);
  const old = await b.send("A", true);
  const release = b.f.delayStop(child);
  const first = b.stop("A", config.first);
  await turn();
  const later = await b.send("A", true);
  b.f.rejectSaves(Number(config.failSecond));
  const second = b.stop("A", config.first === "quiet" ? "user" : "quiet");
  await turn();
  release();
  const requests = await Promise.all([first, second]);
  const owed = saved(b);
  const { conversation } = b.agent("A");
  const held = [old, later].map(({ text, id }): Sent => ({
    from: "main",
    to: conversation,
    text,
    id,
    wait: true,
  }));
  const inboxes = b.inboxes();
  const report = {
    id: reportId(task),
    text: expectedReportText(conversation, "A", { state: "stopped", text: TEXT.userStopped }),
  };
  const defects = [
    ...differs("each request reports its save result", requests, [true, !config.failSecond]),
    ...savedQuestionDefects(held, new Map(held.map(({ text }) => [text, "held"])), owed, inboxes),
    ...stopPolicyDefects(config.first, report, inboxes.get("main")?.entries),
    ...differs(
      "held waiters remain pending",
      [old.observed.done, later.observed.done],
      [false, false],
    ),
  ];
  if (config.wake) {
    const wake = await b.send("A");
    await b.end("A", answer("wake after two stops"));
    defects.push(
      ...differs("both cutoffs before new question", ids(b, "A").slice(1), [
        old.id,
        later.id,
        wake.id,
      ]),
    );
  }
  return scored(defects, { secondSaveRejected: b.f.stats().rejected, woke: Number(config.wake) });
}

async function notification(b: Board, config: Case<"notification">) {
  await b.spawn("A");
  b.begin("A");
  if (config.during === "send") {
    b.f.failChange();
  }
  const q = await b.send("A", true);
  if (config.during === "settlement") {
    b.f.failChange();
  }
  await b.end("A", answer("durable answer"));
  const before = b.counts("A");
  await nextTimer();
  return scored(
    [
      ...differs("saved caller gets its answer despite notification", q.observed.got, {
        text: "durable answer",
      }),
      ...differs("notification did not cause a new reservation", b.counts("A"), before),
      ...differs("settlement remains saved", b.agent("A").run, null),
      ...differs(
        "post-save notification exception is visible",
        b.f.errors.some((err) => String(err).includes("synthetic notification failure")),
        true,
      ),
    ],
    { notified: b.f.errors.length },
  );
}

async function execute(b: Board, config: Section15) {
  switch (config.kind) {
    case "report-recovery": {
      return recoverTakenReport(b, config);
    }
    case "overlap": {
      return clearingOverlap(b, config);
    }
    case "progress": {
      return progress(b, config);
    }
    case "known-failure": {
      return knownFailure(b, config);
    }
    case "name": {
      return reusedName(b, config);
    }
    case "exited": {
      return exitedSteering(b, config);
    }
    case "stops": {
      return endsWithStops(b, config);
    }
    case "notification": {
      return notification(b, config);
    }
  }
  throw new Error(`unknown section 15 operation ${JSON.stringify(config)}`);
}

export const section15Case = async (config: Section15) =>
  withBoard(async (b) => execute(b, config));
