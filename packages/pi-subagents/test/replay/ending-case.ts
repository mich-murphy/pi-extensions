import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { Schema } from "effect";
import { SAVED_STATE, TEXT } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import { choice, second, turn } from "../fixtures/coordinator-host.ts";
import { deliveryDefects, expectedReportText } from "../fixtures/delivery-oracle.ts";
import type { EndingAction, EndingSchedule } from "./ending-generators.ts";
import { inputOrderDefects } from "./ending-inputs.ts";
import { endingWindow, nextAnswer, wakeAnswer } from "./ending-window.ts";
import type { EndingWindow as Window } from "./ending-window.ts";
import { differs, progressDefects } from "./run-observation.ts";
import { answer, advance, nextTimer, withBoard } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";
import { recordEnding } from "./settlement-case.ts";

const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const aborted = { error: TEXT.endedWithoutAnswer("aborted") };

function observe(call: Promise<unknown>) {
  const result: { done: boolean; ok: boolean; got?: unknown } = { done: false, ok: false };
  void call.then(
    (got) => Object.assign(result, { done: true, ok: true, got }),
    (error: unknown) => Object.assign(result, { done: true, got: String(error) }),
  );
  return result;
}

type Pending = ReturnType<typeof observe> & { expected?: boolean; action?: string };
type Reporter = { end: () => Promise<void>; interrupt: () => void };

async function prepareReporter(w: Window, name: string) {
  const { b } = w;
  await b.spawn(name, { wait: true });
  const ask = await b.send(name, false, "A");
  let delivered = false;
  function publish(outcome: RunOutcome) {
    if (!delivered) {
      delivered = true;
      w.report({
        id: `report:${ask.id}`,
        text: expectedReportText(b.agent(name).conversation, name, outcome),
      });
    }
  }
  return {
    async end() {
      const outcome = answer(`report from ${name}`);
      publish(outcome);
      await b.end(name, outcome);
    },
    interrupt() {
      publish({ state: "failed", text: TEXT.interrupted });
    },
  };
}

async function prepare(w: Window) {
  const { b, config } = w;
  if (config.ending === "no-process" && config.first !== "report") {
    b.f.failLaunch(() => {
      w.exit();
      b.f.rejectSaves(1);
    });
  }
  const task = await b.spawn("A", { wait: true, once: config.first === "once" });
  const forInitialReport =
    config.first === "report" ? await prepareReporter(w, "Initial") : undefined;
  const forQueuedReport = config.queuedReport ? await prepareReporter(w, "Queued") : undefined;
  const arrivals = new Map<number, Reporter>();
  for (const [index, action] of config.actions.entries()) {
    if (action.kind === "report") {
      arrivals.set(index, await prepareReporter(w, `Reporter${index}`));
    }
  }
  const sibling = await b.spawn("B", { wait: true });
  if (forInitialReport === undefined) {
    w.question(task, true, "main", true);
    const first = w.questions[0];
    assert(first !== undefined);
    first.beforeExit = true;
  } else {
    w.setupInputs.push(task.text);
    await b.end("A", answer("setup only"));
    if (config.ending === "no-process") {
      b.f.failLaunch(() => {
        w.exit();
        b.f.rejectSaves(1);
      });
    }
    await forInitialReport.end();
  }
  await forQueuedReport?.end();
  if (config.ending !== "no-process") {
    for (const wait of config.preQuestions) {
      w.question(await b.send("A", wait), wait);
    }
  }
  return { arrivals, sibling, task };
}

function terminal(w: Window) {
  const { b, config } = w;
  const child = b.run("A");
  const taken =
    config.taken &&
    ["answer", "provider", "stopped"].includes(config.ending) &&
    child !== undefined;
  w.taken(taken);
  if (child !== undefined && taken) {
    b.begin("A");
    if (config.ending !== "stopped") {
      recordEnding(child, w.outcome());
    }
  }
  const release = child === undefined ? undefined : b.f.delayStop(child);
  return {
    release,
    exit() {
      w.exit();
      if (child === undefined || !child.live()) {
        return;
      }
      child.exit(
        taken || w.stopBeforeExit() || config.ending === "stopped" ? undefined : w.outcome().text,
      );
      release?.();
    },
  };
}

function exchangeTranscript(b: Board) {
  const file = b.agent("A").sessionFile;
  let original: Buffer | undefined;
  return {
    file,
    change(kind: "move" | "replace" | "put-back") {
      if (kind === "put-back") {
        if (original !== undefined) {
          writeFileSync(file, original);
          original = undefined;
        }
        return;
      }
      original ??= readFileSync(file);
      rmSync(file, { force: true });
      if (kind === "replace") {
        writeFileSync(file, readFileSync(b.agent("B").sessionFile));
      }
    },
    altered: () => original !== undefined,
  };
}

type SchedulePorts = {
  arrivals: ReadonlyMap<number, Reporter>;
  exchange: ReturnType<typeof exchangeTranscript>;
  oldReserved: () => boolean;
  leave: () => void;
};

async function sendQuestion(w: Window, kind: "wait" | "sibling" | "send") {
  const wait = kind === "wait";
  const sibling = kind === "sibling" ? "B" : undefined;
  w.question(await w.b.send("A", wait, sibling), wait, sibling);
  w.restore();
}

function requestEnd(w: Window, kind: "stop" | "archive", fail: boolean): Pending {
  const { b } = w;
  const archive = kind === "archive";
  b.f.rejectSaves(Number(fail));
  const request = observe(b.f.stopFromView(b.agent("A").conversation, archive));
  w.cutoff(!fail, archive);
  w.did(`${kind}:${fail ? "fail" : "save"}`);
  return Object.assign(request, { expected: !fail, action: kind });
}

function requestRestore(w: Window, fail: boolean): Pending {
  const { b } = w;
  const { conversation } = b.agent("A");
  b.f.rejectSaves(Number(fail));
  const request = observe(
    Promise.resolve().then(() => {
      b.f.restore(conversation);
      return undefined;
    }),
  );
  if (!fail) {
    w.restore();
  }
  w.did(`restore:${fail ? "fail" : "save"}`);
  return Object.assign(request, { expected: !fail, action: "restore" });
}

async function sendFromMenu(
  w: Window,
  text: string,
  fail: boolean,
  oldReserved: () => boolean,
): Promise<Pending> {
  const { b, config } = w;
  const { conversation } = b.agent("A");
  b.f.rejectSaves(Number(fail));
  const receipt = observe(
    Promise.resolve().then(() => {
      b.f.message(conversation, text);
      return undefined;
    }),
  );
  await turn();
  w.arrivals.push({ question: text });
  w.questions.push({
    text,
    id: b.f.ids.get(text),
    to: "A",
    from: "main",
    wait: false,
    first: false,
    beforeExit: config.stage === "exiting" && oldReserved(),
    receipt,
    ok: !fail,
  });
  if (!fail) {
    w.restore();
  }
  w.did(`menu:${fail ? "fail" : "save"}`);
  return Object.assign(receipt, { expected: !fail, action: "menu" });
}

async function changeModel(w: Window): Promise<Pending> {
  const next = w.model() === choice.model ? second : choice;
  const receipt = observe(w.b.f.call("update", { name: "A", model: next }));
  await turn();
  w.update(next.model);
  w.defects.model.push(...differs("model change accepted", receipt.ok, true));
  return receipt;
}

async function leaveParent(w: Window, ports: SchedulePorts, kind: "close" | "crash") {
  ports.leave();
  w.noEvidence(ports.exchange.altered());
  w.restart();
  for (const reporter of ports.arrivals.values()) {
    reporter.interrupt();
  }
  await reopen(w, kind);
}

function changeEndingIO(
  w: Window,
  exchange: SchedulePorts["exchange"],
  kind: Extract<EndingAction["kind"], "move" | "replace" | "put-back" | "write">,
) {
  if (kind === "write") {
    w.did(`armed:${kind}`);
  } else {
    exchange.change(kind);
    if (kind === "put-back") {
      w.noEvidence(false);
    }
  }
}

async function performAction(
  w: Window,
  ports: SchedulePorts,
  index: number,
  pending: Array<Pending>,
) {
  const action = w.config.actions[index];
  assert(action !== undefined);
  const { kind, fail } = action;
  w.did(`action:${kind}`);
  switch (kind) {
    case "wait":
    case "sibling":
    case "send": {
      await sendQuestion(w, kind);
      break;
    }
    case "report": {
      await ports.arrivals.get(index)?.end();
      break;
    }
    case "stop":
    case "archive": {
      pending.push(requestEnd(w, kind, fail));
      break;
    }
    case "restore": {
      pending.push(requestRestore(w, fail));
      break;
    }
    case "menu": {
      pending.push(await sendFromMenu(w, `Q#${100 + index};`, fail, ports.oldReserved));
      break;
    }
    case "model": {
      pending.push(await changeModel(w));
      break;
    }
    case "close":
    case "crash": {
      await leaveParent(w, ports, kind);
      break;
    }
    case "move":
    case "replace":
    case "put-back":
    case "write": {
      changeEndingIO(w, ports.exchange, kind);
    }
  }
  await turn();
}

async function reopen(w: Window, kind: "close" | "crash") {
  let attempt = async () => w.b.f.reopen(kind === "crash");
  for (let retry = 0; retry <= w.config.actions.length; retry += 1) {
    try {
      await attempt();
      return;
    } catch (error) {
      assert(String(error).includes("ENOSPC synthetic ending save"), String(error));
      w.did("recovery:retry");
      attempt = async () => {
        w.b.f.recover();
      };
    }
  }
  assert.fail("recovery exceeded the number of armed save faults");
}

const received = (w: Window) => w.questions.map((item) => ({ ...item, got: item.receipt.got }));
type Received = ReturnType<typeof received>;

const callResult = (outcome: RunOutcome) =>
  outcome.state === "answered" ? { text: outcome.text } : { error: outcome.text };

function questionInboxes(w: Window) {
  const { b, questions } = w;
  const entries = b.inboxes();
  const inboxes = new Map(
    [
      ["main", entries.get("main")],
      ["A", entries.get(b.agent("A").conversation)],
      ["B", entries.get(b.agent("B").conversation)],
    ].flatMap(([name, inbox]) =>
      typeof name === "string" && typeof inbox === "object" ? [[name, inbox] as const] : [],
    ),
  );
  const a = inboxes.get("A");
  const sibling = inboxes.get("B");
  const main = inboxes.get("main");
  assert(a !== undefined);
  assert(sibling !== undefined);
  assert(main !== undefined);
  const actualQuestions = new Set(questions.map(({ id }) => id));
  const oldQuestion = questions.find(({ first }) => first);
  const oldCopy =
    oldQuestion !== undefined && w.hadMissingEvidence()
      ? a.entries.findIndex(({ id }) => id === oldQuestion.id)
      : -1;
  inboxes.set("A", {
    ...a,
    entries: a.entries.filter(({ id }, index) => actualQuestions.has(id) && index !== oldCopy),
  });
  inboxes.set("B", {
    ...sibling,
    entries: sibling.entries.filter(({ id }) => id?.startsWith("report:") === true),
  });
  const relevant = new Set(questions.map(({ id }) => `report:${id}`));
  const reported = main.entries.filter(({ id }) => id !== undefined && relevant.has(id));
  inboxes.set("main", { ...main, entries: reported });
  return { inboxes, reported: new Set(reported.map(({ id }) => id)) };
}

function scoreWithdrawn(w: Window, related: Received, reported: ReadonlySet<string | undefined>) {
  const { config, defects, endings } = w;
  if (
    config.stage !== "exiting" ||
    config.first !== "report" ||
    config.ending !== "failed-launch"
  ) {
    return;
  }
  for (const { text, id, got, wait } of related.filter(
    (question) => question.ok !== false && endings.get(question.text) === "withdrawn",
  )) {
    defects.withdrawn.push(
      ...differs(
        `${text}: Archive withdrawal publishes no report`,
        reported.has(`report:${id}`),
        false,
      ),
      ...(wait
        ? differs(`${text}: Archive withdraws the old failure candidate`, got, aborted)
        : []),
    );
  }
}

function scoreWaiter(w: Window, entry: Received[number]) {
  const { defects } = w;
  defects.progress.push(...differs(`${entry.text}: waiter finishes`, entry.receipt.done, true));
  if (entry.cancelled === true) {
    defects.progress.push(
      ...differs("reopening resolves the old waiting call", entry.got, aborted),
    );
  } else if (entry.first && w.hasEvidence()) {
    defects.evidence.push(
      ...differs("old terminal evidence survives settlement", entry.got, callResult(w.outcome())),
    );
  }
}

function score(w: Window) {
  w.defects.delivery.push(...inputOrderDefects(w));
  const { inboxes, reported } = questionInboxes(w);
  const related = received(w);
  w.defects.questions.push(...deliveryDefects(related, w.endings, inboxes));
  scoreWithdrawn(w, related, reported);
  for (const entry of related.filter(({ wait }) => wait)) {
    scoreWaiter(w, entry);
  }
}

async function applySchedule(w: Window, ports: SchedulePorts) {
  const operations: Array<Pending> = [];
  let index = 0;
  while (index < w.config.actions.length && ports.oldReserved()) {
    await performAction(w, ports, index, operations);
    index += 1;
  }
  return operations;
}

function reserveProbe(
  w: Window,
  original: string | undefined,
  exchange: ReturnType<typeof exchangeTranscript>,
) {
  const { b, config } = w;
  let read = false;
  let wrote = false;
  let change: "move" | "replace" | undefined;
  const isOldDecision = (content: string) => {
    const next = decodeState(content);
    return next.agents.find(({ name }) => name === "A")?.run?.id !== original;
  };
  const first = config.actions[0]?.kind;
  if (config.stage === "read" && (first === "move" || first === "replace")) {
    change = first;
  }
  b.f.observeIO(
    (content) => {
      if (!wrote && isOldDecision(content)) {
        wrote = true;
        w.did("ending:pre-rename");
        if (read && change !== undefined) {
          exchange.change(change);
          w.did("ending:changed-between-read-and-save");
        }
      }
      if (
        isOldDecision(content) &&
        (w.counts["armed:write"] ?? 0) > (w.counts["injected:write"] ?? 0)
      ) {
        w.did("injected:write");
        throw new Error("ENOSPC synthetic ending save");
      }
    },
    (file, run) => {
      if (file !== exchange.file || run !== original) {
        return;
      }
      if (!read) {
        w.noEvidence(exchange.altered());
      }
      read = true;
      w.did("ending:read");
    },
    (agent) => {
      if (agent.name === "A" && agent.run?.id !== original) {
        exchange.change("put-back");
      }
    },
  );
}

function reachStage(w: Window, ending: ReturnType<typeof terminal>, file: string) {
  const { b, config } = w;
  switch (config.stage) {
    case "exiting": {
      return;
    }
    case "unread": {
      b.f.failRead(file);
      break;
    }
    case "read": {
      b.f.rejectSaves(1);
      break;
    }
    case "retry": {
      b.f.rejectSaves(Number(config.ending !== "no-process"));
      break;
    }
  }
  ending.exit();
}

async function drain(w: Window, part: "next" | "wake", oldRun: string | undefined, limit: number) {
  const { b } = w;
  for (let n = 0; n < limit; n += 1) {
    const child = b.run("A");
    if (child?.live() !== true || child.input.bootstrap.run === oldRun) {
      return;
    }
    w.defects.model.push(
      ...differs(
        "successor launch uses latest saved model",
        child.input.agent.model,
        w.model() === second.model ? second : choice,
      ),
    );
    await b.end("A", part === "next" ? nextAnswer : wakeAnswer);
  }
}

function checkReached(w: Window) {
  const { config } = w;
  const { rejected, rejectedReads } = w.b.f.stats();
  w.did(`stage:${config.stage}`);
  w.did(`ending:${config.ending}`);
  w.did(`first:${config.first}`);
  w.did(`first-taken:${w.hasEvidence()}`);
  if (config.stage === "unread") {
    assert.equal(rejectedReads, 1, "first read failed before the schedule");
  } else if (config.stage !== "exiting") {
    assert.equal(rejected, 1, "ending save failed before the schedule");
  }
  if (config.stage === "read") {
    assert.equal(w.counts["ending:read"], 1, "read succeeded before the rejected save");
  }
}

function scoreRestore(w: Window, before: number) {
  const { actions } = w.config;
  const saved = (wanted: "archive" | "restore") =>
    actions.some(({ kind, fail }) => kind === wanted && !fail);
  if (saved("archive") && saved("restore") && !actions.some(({ kind }) => kind === "report")) {
    w.defects.restore.push(
      ...differs("Restore alone starts no successor", w.b.counts("A").reserved, before),
    );
  }
}

function scoreReportWake(w: Window, before: number) {
  const { ending, first } = w.config;
  const holdsBatch =
    first === "report" && (ending === "unacknowledged" || ending === "failed-launch");
  if (!holdsBatch || !w.readyReport() || !w.afterExitReport()) {
    return;
  }
  const key = `report-wake:${ending}`;
  w.did(key);
  for (const { text, wait, beforeExit } of w.questions) {
    const kind = wait ? "waited" : "reported";
    if (beforeExit) {
      w.did(`${key}:before-exit:${kind}`);
    }
    if (w.endings.get(text) === "held") {
      w.did(`${key}:held:${kind}`);
    }
  }
  w.defects.reportWake.push(
    ...differs(
      "post-exit report woke the held batch before the final wake",
      w.b.counts("A").reserved,
      before + 1,
    ),
  );
}

async function wakeAndDrain(
  w: Window,
  { original, before, budget }: { original: string | undefined; before: number; budget: number },
) {
  const { b } = w;
  const hasWake = w.questions.some(({ text, ok }) => ok !== false && !w.endings.has(text));
  if (!hasWake) {
    scoreRestore(w, before);
  }
  scoreReportWake(w, before);
  if (hasWake || w.readyReport()) {
    w.assign("next");
  }
  await drain(w, "next", original, budget);
  w.question(await b.send("A", true), true);
  w.assign("wake");
  await drain(w, "wake", original, budget);
  await drainSibling(b);
  await nextTimer();
}

function scoreEnd(w: Window, pending: ReadonlyArray<Pending>, budget: number) {
  const { b, config, defects } = w;
  defects.progress.push(
    ...progressDefects("A", b.counts("A"), budget),
    ...differs("drained final reservation", b.agent("A").run, null),
    ...pending.flatMap(({ ok, expected, action }) =>
      expected === undefined ? [] : differs(`${action}: requested save result`, ok, expected),
    ),
    ...differs(
      "overlapping operations all finish",
      pending.map(({ done }) => done),
      pending.map(() => true),
    ),
  );
  defects.model.push(...differs("no exited process receives a model request", b.f.modelOnExit, []));
  score(w);
  if (w.counts[`report-wake:${config.ending}`] !== undefined) {
    defects.reportWake.push(...defects.questions, ...defects.delivery);
  }
}

async function exercise(w: Window) {
  const { b, config } = w;
  const { arrivals } = await prepare(w);
  const exchange = exchangeTranscript(b);
  const ending = terminal(w);
  const original = b.agent("A").run?.id;
  const before = b.counts("A").reserved;
  const budget = before + config.actions.length + 1 + w.reports.length;
  b.f.limit(b.agent("A").conversation, budget);
  b.f.rejectModelOnExit();
  const oldReserved = () => b.agent("A").run?.id === original;
  try {
    reserveProbe(w, original, exchange);
    if (config.ending === "stopped") {
      w.cutoff(true, false);
      observe(b.f.stopFromView(b.agent("A").conversation, false));
    }
    reachStage(w, ending, exchange.file);
    await turn();
    checkReached(w);
    const pending = await applySchedule(w, {
      arrivals,
      exchange,
      oldReserved,
      leave: () => {
        ending.exit();
      },
    });
    if (oldReserved()) {
      ending.exit();
      await turn();
      await advance(1000 * (config.actions.length + 2));
    }
    exchange.change("put-back");
    w.settle();
    await wakeAndDrain(w, { original, before, budget });
    scoreEnd(w, pending, budget);
  } finally {
    ending.release?.();
    exchange.change("put-back");
    b.f.observeIO();
  }
}

async function drainSibling(b: Board) {
  if (b.run("B")?.live() !== true) {
    await b.send("B", true);
  }
  await b.end("B", answer("sibling done"));
}

export async function endingCase(config: EndingSchedule) {
  return withBoard(async (b) => {
    const w = endingWindow(b, config);
    await exercise(w);
    return { defects: w.defects, counts: w.counts };
  });
}
