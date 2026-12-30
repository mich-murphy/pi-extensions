import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { vi } from "vitest";
import { childSessions } from "../../child-session.ts";
import { RUN_ENTRY, SAVED_STATE, TEXT } from "../../contract.ts";
import type {
  ChildSessions,
  Endpoint,
  OwedMessage,
  RunInput,
  RunOutcome,
  SavedAgent,
  StartChild,
  ToolAction,
} from "../../contract.ts";
import { stateFile } from "../../state.ts";
import { openTools } from "../../tools.ts";
import { REPORT_TYPE } from "../../view.ts";
import { choice, turn as settle } from "../fixtures/coordinator-host.ts";
import {
  childBranch,
  childInputs,
  deliveryDefects,
  inputMarker,
  savedQuestionDefects,
  settleQuestion,
  transcriptEntry,
} from "../fixtures/delivery-oracle.ts";
import type {
  Disposition,
  Ending,
  Received,
  Sent,
  SettlementFacts,
} from "../fixtures/delivery-oracle.ts";
import { storeFixture } from "../fixtures/run-store.ts";
import { transcriptChild } from "../fixtures/transcript-child.ts";
import type { TranscriptChild } from "../fixtures/transcript-child.ts";
import { observeSessions } from "./session-adapter.ts";

const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const signal = () => new AbortController().signal;
const died = { state: "failed", text: "Failed: it died." } as const;

const providerStop = { state: "stopped", text: TEXT.providerAborted, cause: "provider" } as const;
const replyAnswer = { state: "answered", text: "R#1;", reply: { count: 1 } } as const;
const plainAnswer = { state: "answered", text: "R#1;" } as const;
const startupFailure = {
  state: "failed",
  text: "Failed: the child exited before the first task.",
} as const;
const mainEndpoint = { kind: "main", conversation: "owner" } as const;
export const taskKinds = ["plain", "once", "schema", "both"] as const;
export const boundaryKinds = [
  "quit",
  "crash",
  "stop",
  "archive",
  "refused",
  "unacknowledged",
] as const;
export type Lifecycle = {
  task: (typeof taskKinds)[number];
  wait: boolean;
  queued: ReadonlyArray<boolean>;
  cancel: boolean;
};
export type LifecycleEvent =
  | { kind: "boundary"; event: (typeof boundaryKinds)[number] }
  | { kind: "wake"; event: "normal" | "model-missing" | "launcher-throws"; wait: boolean }
  | { kind: "save-race"; failures: number; event: "stop" | "archive" | "second-stop" }
  | { kind: "end"; event: "answer" | "failure" | "provider"; stop: boolean; take: boolean };

export function lifecycleHarness(dir: string, alternate?: StartChild) {
  const file = join(dir, "parent.jsonl");
  const saved = stateFile(file, mainEndpoint.conversation);
  const disk = storeFixture();
  const ids = new Map<string, string>();
  const runs: Array<TranscriptChild> = [];
  let transport: "normal" | "model-missing" | "launcher-throws" | "async-no-pid" = "normal";
  let attempts = 0;
  let launchFault: (() => void) | undefined;
  let onWrite: ((content: string) => void) | undefined;
  let onRead: ((file: string, run: string) => void) | undefined;
  let onRelocate: ((agent: SavedAgent) => void) | undefined;
  let afterCommit: (() => void) | undefined;
  let rejectExitedModel = false;
  const modelOnExit: Array<string> = [];
  let reject = 0;
  let rejected = 0;
  let readFault: true | string | undefined;
  let rejectedReads = 0;
  const clearFaults = new Set<string>();
  let clearFailures = 0;
  const savedDecisions = new Map<string, OwedMessage>();
  const writes: Array<{ to: string; entry: RunInput; saved: OwedMessage | undefined }> = [];
  const reserved = new Map<string, { conversation: string; first: string }>();
  const relocationAttempts = new Map<string, number>();
  const exitedSteers: Array<{ conversation: string; id: string }> = [];
  const stops = new Map<TranscriptChild, PromiseWithResolvers<undefined>>();
  const errors: Array<unknown> = [];
  let failChange = false;
  let bound: { conversation: string; budget: number } | undefined;
  const exceeded = () =>
    bound !== undefined &&
    [...reserved.values()].filter(({ conversation }) => conversation === bound?.conversation)
      .length > bound.budget;
  const sessions = observeSessions(
    {
      readRun(...args: Parameters<ChildSessions["readRun"]>) {
        if (readFault === true || readFault === args[0]) {
          readFault = undefined;
          rejectedReads += 1;
          throw new Error("EIO synthetic transcript read");
        }
        const evidence = childSessions.readRun(...args);
        onRead?.(args[0], args[1]);
        return evidence;
      },
      async relocate(agent, cwd) {
        onRelocate?.(agent);
        relocationAttempts.set(
          agent.conversation,
          (relocationAttempts.get(agent.conversation) ?? 0) + 1,
        );
        return childSessions.relocate(agent, cwd);
      },
    },
    (agent, entry) => {
      if (entry.id.startsWith("report:")) {
        writes.push({ to: agent.conversation, entry, saved: savedDecisions.get(entry.id) });
      }
    },
  );
  disk.failSaves((content) => {
    onWrite?.(content);
    if (reject > 0) {
      reject -= 1;
      rejected += 1;
      return true;
    }
    if (exceeded()) {
      return true;
    }
    const { messages } = decodeState(content);
    const removed = [...clearFaults].find(
      (id) =>
        writes.some(({ entry }) => entry.id === id) &&
        !messages.some((message) => message.id === id),
    );
    if (removed !== undefined) {
      clearFaults.delete(removed);
      clearFailures += 1;
      return true;
    }
    return false;
  });
  const remember = ({ agents, messages }: ReturnType<typeof decodeState>) => {
    for (const { conversation, run } of agents) {
      if (run !== null) {
        reserved.set(run.id, { conversation, first: run.first });
      }
    }
    for (const message of messages) {
      const { id, text, answer } = message;
      if (answer === "none" && id.startsWith("report:")) {
        savedDecisions.set(id, message);
      }
      const marker = inputMarker(text);
      if (marker !== undefined) {
        ids.set(marker, id);
      }
    }
  };
  const start: StartChild = (input) => {
    attempts += 1;
    if (launchFault !== undefined) {
      const fault = launchFault;
      launchFault = undefined;
      fault();
      throw new Error("synthetic launcher thrown");
    }
    if (transport === "launcher-throws") {
      throw new Error("synthetic launcher thrown");
    }
    if (transport === "async-no-pid") {
      assert(alternate !== undefined);
      return alternate(input);
    }
    const child = transcriptChild(input);
    runs.push(child);
    return {
      ...child.run,
      steer(message) {
        if (!child.live()) {
          exitedSteers.push({ conversation: input.agent.conversation, id: message.id });
        }
        child.run.steer(message);
      },
      async setModel(model) {
        if (rejectExitedModel && !child.live()) {
          modelOnExit.push(model.model);
          throw new Error("synthetic child already exited");
        }
        await child.run.setModel(model);
      },
      async stop() {
        await stops.get(child)?.promise;
        await child.run.stop();
      },
    };
  };
  const open = () => {
    const lost = Promise.withResolvers<undefined>();
    const store = disk.open(saved, mainEndpoint.conversation, () => {
      lost.resolve(undefined);
    });
    store.claim();
    const tools = openTools({
      main: mainEndpoint,
      file,
      cwd: dir,
      model: () => choice,
      hasModel: () => transport !== "model-missing",
      inventory: () => ({ direct: [], codemode: null, namespaces: [] }),
      trusted: () => false,
      forkPoint: () => undefined,
      start,
      sessions,
      store: {
        ...store,
        commit(next) {
          try {
            store.commit(next);
            remember(next);
          } finally {
            afterCommit?.();
          }
        },
      },
      changed() {
        if (failChange) {
          failChange = false;
          throw new Error("synthetic notification failure after save");
        }
      },
      error(error) {
        errors.push(error);
      },
    });
    void lost.promise.then(async () =>
      tools.close(() => {
        store.release();
      }),
    );
    return { store, tools };
  };
  let parent = open();
  async function reopen(crash: boolean) {
    const old = parent;
    if (crash) {
      disk.expire(saved);
      parent = open();
      try {
        parent.tools.recover();
      } finally {
        await old.tools.close(() => {
          old.store.release();
        });
      }
    } else {
      await old.tools.close(() => {
        old.store.release();
      });
      parent = open();
      parent.tools.recover();
    }
    await settle();
  }
  return {
    ids,
    runs,
    modelOnExit,
    observeIO(
      write?: (content: string) => void,
      read?: (file: string, run: string) => void,
      relocate?: (agent: SavedAgent) => void,
      committed?: () => void,
    ) {
      onWrite = write;
      onRead = read;
      onRelocate = relocate;
      afterCommit = committed;
    },
    failLaunch(effect: () => void) {
      launchFault = effect;
    },
    rejectModelOnExit() {
      rejectExitedModel = true;
    },
    message(conversation: string, text: string) {
      parent.tools.sendFromView(conversation, text);
    },
    writes,
    reserved,
    relocationAttempts,
    exitedSteers,
    errors,
    limit(conversation: string, budget: number) {
      bound = { conversation, budget };
    },
    delayStop(child: TranscriptChild) {
      const gate = Promise.withResolvers<undefined>();
      stops.set(child, gate);
      return () => {
        gate.resolve(undefined);
      };
    },
    stopFromView: async (conversation: string, archive: boolean) =>
      parent.tools.stopFromView(conversation, archive),
    failChange() {
      failChange = true;
    },
    clearReadFault() {
      readFault = undefined;
    },
    failRead(transcript?: string) {
      readFault = transcript ?? true;
    },
    failClearing(id: string) {
      clearFaults.add(id);
    },
    recover() {
      parent.tools.recover();
    },
    restore(conversation: string) {
      parent.tools.restoreFromView(conversation);
    },
    callFrom: async (from: Endpoint, args: object) =>
      parent.tools.invoke("send", args, from, signal()),
    call: async (action: ToolAction, args: object, abort = signal()) =>
      parent.tools.invoke(action, args, mainEndpoint, abort),
    reopen,
    setTransport(value: typeof transport) {
      transport = value;
    },
    rejectSaves(count: number) {
      reject = count;
    },
    stats: () => ({ attempts, rejected, rejectedReads, clearFailures }),
    saved: () => parent.store.get(),
    async close() {
      for (const gate of stops.values()) {
        gate.resolve(undefined);
      }
      await parent.tools.close(() => {
        parent.store.release();
      });
    },
    deliver(): Array<Received> {
      const reports = parent.tools.owedToMain();
      parent.tools.delivered(new Set(reports.map(({ id }) => id)));
      return reports.flatMap(({ id, text }) =>
        transcriptEntry({
          type: "custom_message",
          customType: REPORT_TYPE,
          content: text,
          details: { id },
        }),
      );
    },
  };
}

export function lifecycleModel(sent: ReadonlyArray<Sent>, once: boolean) {
  const endings = new Map<string, Disposition>();
  const rows: Array<number> = [];
  let archived = false;
  function finish(facts: SettlementFacts, established: ReadonlyMap<string, Ending> = new Map()) {
    const open = sent.filter(({ ok, text }) => ok !== false && !endings.has(text));
    const task = sent[0];
    const taskRow =
      task === undefined || !open.includes(task)
        ? undefined
        : settleQuestion({
            ...facts,
            ...withEnding(established.get(task.text)),
          }).row;
    const onceEnded = once && (taskRow === 1 || taskRow === 4);
    archived ||= onceEnded || facts.archive === true;
    for (const { text } of open) {
      const { row, disposition } = settleQuestion({
        ...facts,
        ...withEnding(established.get(text)),
        onceEnded,
      });
      rows.push(row);
      if (disposition !== undefined) {
        endings.set(text, disposition);
      }
    }
  }
  function wake() {
    archived = false;
    for (const [text, ending] of endings) {
      if (ending === "held") {
        endings.delete(text);
      }
    }
  }
  return { endings, finish, wake, rows, archived: () => archived };
}

const withEnding = (established: Ending | undefined) =>
  established === undefined ? {} : { established };
const recorded = (part: string, outcome: RunOutcome, read: ReadonlyArray<Sent>, unread = false) =>
  new Map(
    read.map(
      ({ text }) => [text, { part, outcome, ...(unread && { unread: true as const }) }] as const,
    ),
  );

function lifecycleCalls(
  f: ReturnType<typeof lifecycleHarness>,
  config: Lifecycle,
  once: boolean,
  reply: boolean,
) {
  const sent: Array<Sent> = [];
  const queued = new Map<Sent, AbortController>();
  async function question(action: "spawn" | "send", wait: boolean) {
    const text = `Q#${sent.length + 1};`;
    const message: Sent = {
      text,
      from: "main",
      to: "A",
      wait,
      ...(action === "spawn" && { reply }),
      ...(action === "spawn" && (reply || once) && { task: { reply, archive: once } }),
    };
    sent.push(message);
    const abort = new AbortController();
    queued.set(message, abort);
    const args =
      action === "spawn"
        ? {
            name: "A",
            task: text,
            wait: config.wait || (reply && !once),
            once,
            ...(reply && { schema: { type: "object" } }),
          }
        : { to: "A", message: text, wait };
    const call = f.call(action, args, abort.signal).then(
      (got) => {
        message.got = got;
        message.ok = true;
        return undefined;
      },
      () => {
        message.ok = false;
      },
    );
    const until = Date.now() + 2000;
    while (!f.ids.has(text) && message.ok === undefined && Date.now() < until) {
      await settle();
    }
    assert(f.ids.has(text), `${text}: setup question was not accepted`);
    if (!wait) {
      await call;
    }
  }
  function cancel() {
    for (const [message, abort] of queued) {
      if (message.wait && message.ok === undefined) {
        message.cancelled = true;
        abort.abort();
      }
    }
  }
  return { sent, question, cancel };
}

export function recordEnding(child: TranscriptChild, outcome: RunOutcome) {
  const { input } = child;
  SessionManager.open(input.agent.sessionFile, dirname(input.agent.sessionFile)).appendCustomEntry(
    RUN_ENTRY,
    { run: input.bootstrap.run, state: "ended", outcome },
  );
}

function lifecycleContext(f: ReturnType<typeof lifecycleHarness>, config: Lifecycle) {
  const once = config.task === "once" || config.task === "both";
  const reply = config.task === "schema" || config.task === "both";
  const { sent, question, cancel } = lifecycleCalls(f, config, once, reply);
  const model = lifecycleModel(sent, once);
  const operationCounts: Record<string, number> = {};
  const checkpoints: Array<string> = [];
  const did = (key: string) => {
    operationCounts[key] = (operationCounts[key] ?? 0) + 1;
  };
  const answer = reply ? replyAnswer : plainAnswer;
  const stop = async (archive = false) =>
    f.call("stop", { name: "A", archive }).then(
      () => true,
      () => false,
    );
  async function reopen(crash: boolean) {
    for (const item of sent) {
      if (item.wait && item.ok === undefined) {
        item.cancelled = true;
      }
    }
    await f.reopen(crash);
    did(crash ? "crash" : "quit-and-reopen");
  }
  return {
    f,
    once,
    reply,
    sent,
    question,
    cancel,
    model,
    operationCounts,
    checkpoints,
    did,
    answer,
    stop,
    reopen,
  };
}

type LifecycleContext = ReturnType<typeof lifecycleContext>;
type EventOf<K extends LifecycleEvent["kind"]> = Extract<LifecycleEvent, { kind: K }>;
type EndingObservation = { raceOutcome?: RunOutcome; failedWake?: RunOutcome };

async function queueStartup(context: LifecycleContext, config: Lifecycle) {
  const { f, once, reply, sent, question, cancel, did } = context;
  await question("spawn", config.wait || once || reply);
  let mode = "report";
  if (config.wait || (reply && !once)) {
    mode = "explicit-wait";
  } else if (once) {
    mode = "implicit-wait";
  }
  did(`spawn:${config.task}:${mode}`);
  for (const wait of config.queued) {
    await question("send", wait);
    did(wait ? "pre-ack:wait" : "pre-ack:send");
  }
  if (config.cancel && sent.some(({ wait, ok }) => wait && ok === undefined)) {
    cancel();
    did(`cancel:${config.task}`);
  }
  await settle();
  const [first] = f.runs;
  assert(first !== undefined, "setup did not launch the child");
  return first;
}

async function startupBoundary(
  context: LifecycleContext,
  first: TranscriptChild,
  event: EventOf<"boundary">,
) {
  const { model, reopen, sent, stop, did } = context;
  const { event: kind } = event;
  const closed = kind === "quit" || kind === "crash";
  const reason = kind === "refused" ? "Failed: batch refused." : undefined;
  const failure = { state: "failed", text: reason ?? TEXT.failed(TEXT.childExited) } as const;
  model.finish(
    { part: "initial", closed, archive: kind === "archive", stop: kind === "stop" },
    closed || kind === "archive" || kind === "stop"
      ? undefined
      : recorded("initial", failure, sent.slice(0, 1), true),
  );
  if (closed) {
    await reopen(kind === "crash");
  } else if (kind === "stop" || kind === "archive") {
    assert(await stop(kind === "archive"));
    did(`pre-ack:${kind}`);
  } else {
    first.exit(reason);
    did(`pre-ack:${kind}`);
  }
}

async function wakeHeldTask(context: LifecycleContext, event: EventOf<"wake">) {
  const { f, model, reopen, stop, question, sent, did, checkpoints } = context;
  model.finish({ part: "initial", stop: true });
  assert(await stop());
  did("pre-ack:stop");
  await reopen(false);
  const saved = f.saved();
  const [agent] = saved.agents;
  assert(agent !== undefined);
  const heldInboxes = new Map([
    ["main", { conversation: mainEndpoint.conversation, entries: [] }],
    ["A", { conversation: agent.conversation, entries: [] }],
  ]);
  checkpoints.push(
    ...savedQuestionDefects(
      sent.map((item) => ({ ...item, id: f.ids.get(item.text) })),
      model.endings,
      new Map(saved.messages.map((message) => [message.id, message])),
      heldInboxes,
    ),
  );
  if (agent.run !== null || agent.archived) {
    checkpoints.push("held task must not run or archive during recovery");
  }
  f.setTransport(event.event);
  await question("send", event.wait);
  model.wake();
  did(`wake:${event.event}`);
  if (event.event !== "normal") {
    const outcome = {
      state: "failed",
      text:
        event.event === "model-missing" ? TEXT.modelNotSent(choice) : TEXT.failed(TEXT.notStarted),
    } as const;
    model.finish({ part: "wake" }, recorded("wake", outcome, sent.slice(0, 1), true));
    return { failedWake: outcome };
  }
  return {};
}

async function retryStartFailure(
  context: LifecycleContext,
  first: TranscriptChild,
  event: EventOf<"save-race">,
) {
  const { f, model, sent, stop, did } = context;
  f.rejectSaves(event.failures);
  first.exit(startupFailure.text);
  await settle();
  did("failure-before-first");
  const saved = await stop(event.event === "archive");
  did(
    `retry-interleave:${event.event === "archive" ? "archive" : "stop"}:${saved ? "saved" : "failed"}`,
  );
  if (event.event === "second-stop") {
    const pending = f.saved().agents.some(({ run }) => run !== null);
    await stop();
    did(pending ? "retry-interleave:second-stop" : "second-stop-after-settlement");
  }
  model.finish(
    {
      part: "initial",
      stop: event.event !== "archive" || !saved,
      archive: event.event === "archive" && saved,
    },
    recorded("initial", startupFailure, sent.slice(0, 1), true),
  );
}

async function finishRecordedRun(
  context: LifecycleContext,
  first: TranscriptChild,
  event: EventOf<"end">,
) {
  const { model, sent, answer, stop, did } = context;
  const outcome = { answer, failure: died, provider: providerStop }[event.event];
  first.start();
  if (event.take) {
    const before = first.taken.flat().length;
    first.take();
    if (first.taken.flat().length > before) {
      did("take-batch");
    }
  }
  model.finish(
    { part: "initial", stop: event.stop },
    recorded("initial", outcome, event.take ? sent : sent.slice(0, 1)),
  );
  if (event.stop) {
    recordEnding(first, outcome);
    assert(await stop());
    did(`recorded-${event.event}:stop`);
    return { raceOutcome: outcome };
  }
  first.end(outcome);
  did(`end:${event.event}`);
  return {};
}

async function applyLifecycleEvent(
  context: LifecycleContext,
  first: TranscriptChild,
  event: LifecycleEvent,
): Promise<EndingObservation> {
  switch (event.kind) {
    case "boundary": {
      await startupBoundary(context, first, event);
      break;
    }
    case "wake": {
      return wakeHeldTask(context, event);
    }
    case "save-race": {
      await retryStartFailure(context, first, event);
      break;
    }
    case "end": {
      return finishRecordedRun(context, first, event);
    }
  }
  return {};
}

async function observeRetries(context: LifecycleContext, config: Lifecycle) {
  const { f, model, did } = context;
  await settle();
  await vi.advanceTimersByTimeAsync(4000);
  await settle();
  const { rejected } = f.stats();
  if (rejected > 0) {
    did(`saves-rejected:${rejected}`);
  }
  if (model.rows.includes(3)) {
    did(`held:${config.task}`);
  }
}

function settleFollowUp(context: LifecycleContext, failedWake: RunOutcome | undefined) {
  const { f, model, sent, answer, did } = context;
  const expectedNext = sent.filter(({ text }) => !model.endings.has(text));
  if (failedWake !== undefined) {
    for (const next of expectedNext) {
      model.finish({ part: next.text }, recorded(next.text, failedWake, [next], true));
    }
  } else if (expectedNext.length > 0) {
    model.finish({ part: "next" }, recorded("next", answer, expectedNext));
    const next = f.runs[1];
    if (next?.live() === true) {
      next.start();
      next.take();
      next.end(answer);
      did("next-batch-taken");
    }
  }
}

function scoreLifecycle(context: LifecycleContext, raceOutcome: RunOutcome | undefined) {
  const { f, model, sent, operationCounts, checkpoints } = context;
  const saved = f.saved();
  const [agent] = saved.agents;
  assert(agent !== undefined);
  const owed = new Map(saved.messages.map((message) => [message.id, message]));
  const inboxes = new Map([
    ["main", { conversation: mainEndpoint.conversation, entries: f.deliver() }],
    [
      "A",
      { conversation: agent.conversation, entries: childInputs(childBranch(agent.sessionFile)) },
    ],
  ]);
  const scored = sent.map((item) => ({ ...item, id: f.ids.get(item.text) }));
  const defects = [
    ...checkpoints,
    ...sent.filter(({ ok }) => ok === false).map(({ text }) => `${text}: accepted question threw`),
    ...deliveryDefects(scored, model.endings, inboxes),
    ...savedQuestionDefects(scored, model.endings, owed, inboxes),
  ];
  if (agent.archived !== model.archived()) {
    defects.push("A: wrong archive disposition");
  }
  if (raceOutcome !== undefined && !isDeepStrictEqual(agent.latestOutcome, raceOutcome)) {
    defects.push("A: recorded outcome did not survive Stop");
  }
  if (agent.run !== null) {
    defects.push("A: unexpected or unsettled next run");
  }
  return { defects, rows: model.rows, operations: operationCounts };
}

export async function lifecycleCase(config: Lifecycle, event: LifecycleEvent) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "subagents-lifecycle-"));
  const f = lifecycleHarness(dir);
  const context = lifecycleContext(f, config);
  try {
    const first = await queueStartup(context, config);
    const { failedWake, raceOutcome } = await applyLifecycleEvent(context, first, event);
    await observeRetries(context, config);
    settleFollowUp(context, failedWake);
    await settle();
    return scoreLifecycle(context, raceOutcome);
  } finally {
    f.rejectSaves(0);
    await f.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}
