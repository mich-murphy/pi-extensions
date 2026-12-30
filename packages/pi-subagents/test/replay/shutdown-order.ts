import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { vi } from "vitest";
import { startChild } from "../../child-process.ts";
import { childSessions } from "../../child-session.ts";
import { CHILD_RPC, RUN_ENTRY, SAVED_STATE, TEXT } from "../../contract.ts";
import type { StartChild, StartChildInput } from "../../contract.ts";
import { stateFile } from "../../state.ts";
import { host, state, turn } from "../fixtures/coordinator-host.ts";
import { expectedReportText, inputMarker } from "../fixtures/delivery-oracle.ts";
import { storeFixture } from "../fixtures/run-store.ts";
import { transcriptChildren } from "../fixtures/transcript-child.ts";
import { identifiedInputs, differs } from "./run-observation.ts";
import { advance, answer } from "./section15-harness.ts";

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const wireCommand = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      type: Schema.String,
    }),
  ),
);
const failure = { state: "failed", text: TEXT.failed(TEXT.childExited) } as const;
const stopped = { state: "stopped", text: TEXT.userStopped } as const;

type Config = Parameters<typeof shutdownOrderCase>[0];

class StalledChild extends ChildProcess {
  override readonly pid = 4000;
  override readonly stdin = new PassThrough();
  override readonly stdout = new PassThrough();
  override readonly stderr = new PassThrough();
  override readonly stdio: ChildProcessWithoutNullStreams["stdio"] = [
    this.stdin,
    this.stdout,
    this.stderr,
    null,
    null,
  ];
  readonly commands: Array<ReturnType<typeof wireCommand>> = [];
  constructor(readonly input: StartChildInput) {
    super();
    this.stdin.on("data", (chunk: Buffer) => this.commands.push(wireCommand(chunk.toString())));
  }
  override kill(): never {
    throw new Error("unexpected signal to synthetic child");
  }
  exit() {
    this.emit("exit", 0, null);
  }
  emitRecord(record: object) {
    this.stdout.write(`${JSON.stringify(record)}\n`);
  }
  async requestBatch() {
    const { input } = this;
    this.emitRecord({
      type: "response",
      success: true,
      id: this.commands[0]?.id,
      data: {
        sessionId: input.agent.conversation,
        model: { provider: input.agent.model.provider, id: input.agent.model.model },
        thinkingLevel: input.agent.model.thinking,
      },
    });
    await turn();
    assert(this.commands[1]?.id !== undefined && this.commands[2] === undefined);
  }
  async stall() {
    await this.requestBatch();
    const { agent, bootstrap } = this.input;
    SessionManager.open(agent.sessionFile, dirname(agent.sessionFile)).appendCustomEntry(
      RUN_ENTRY,
      {
        run: bootstrap.run,
        state: "started",
      },
    );
    const id = this.commands[1]?.id;
    this.emitRecord({
      type: "extension_ui_request",
      method: "setStatus",
      statusKey: `${CHILD_RPC.batchCommand}:${id}`,
      statusText: "ready",
    });
    this.emitRecord({ type: "response", success: true, id });
    await turn();
    assert.equal(
      this.commands[2]?.type,
      "prompt",
      "batch acknowledged but prompt still unanswered",
    );
  }
  async finishTranscript(outcome: ReturnType<typeof answer>) {
    this.emitRecord({
      type: "response",
      success: true,
      id: this.commands[2]?.id,
      data: { disposition: "started" },
    });
    await turn();
    const { agent, bootstrap, first } = this.input;
    const session = SessionManager.open(agent.sessionFile, dirname(agent.sessionFile));
    session.appendMessage({ role: "user", content: first, timestamp: 0 });
    session.appendCustomEntry(RUN_ENTRY, { run: bootstrap.run, state: "ended", outcome });
  }
  fail() {
    this.stdin.emit("error", new Error("EPIPE synthetic prompt transport"));
  }
}

type Parent = Awaited<ReturnType<typeof host>>;
type HostResult = Awaited<ReturnType<Parent["call"]>>;

function observe(call: Promise<HostResult>) {
  const result: { got?: HostResult | string } = {};
  void call.then(
    (got) => Object.assign(result, { got }),
    (error: unknown) => Object.assign(result, { got: String(error) }),
  );
  return result;
}

async function reorder(
  child: StalledChild,
  stop: () => Promise<HostResult>,
  first: Config["first"],
  stoppedOnDisk: () => boolean,
) {
  if (first === "failure") {
    child.fail();
    assert(child.stdin.writableEnded, "failure started shutdown before Stop");
  }
  const request = observe(stop());
  await turn();
  assert(child.stdin.writableEnded, "shutdown started without reaping the child");
  assert(stoppedOnDisk(), "Stop was saved while the child was still unreaped");
  if (first === "stop") {
    child.fail();
  }
  child.exit();
  await turn();
  return request;
}

async function waitFor<T>(get: () => T | undefined): Promise<T> {
  const deadline = performance.now() + 2000;
  while (performance.now() < deadline) {
    const value = get();
    if (value !== undefined) {
      return value;
    }
    await turn();
  }
  throw new Error("synthetic launch did not arrive");
}

function scenario(s: ReturnType<typeof state> & { file: string }) {
  const disk = storeFixture();
  const children = transcriptChildren();
  const parents: Array<Parent> = [];
  let child: StalledChild | undefined;
  const start: StartChild = (input) =>
    child === undefined
      ? startChild(
          new URL("../../index.ts", import.meta.url),
          input,
          () => {
            child = new StalledChild(input);
            return child;
          },
          async () => [],
        )
      : children.start(input);
  return {
    children,
    child: async () => waitFor(() => child),
    read: () => decode(readFileSync(stateFile(s.file, s.owner), "utf8")),
    async open() {
      const parent = await host(s, { start, sessions: childSessions, openStore: disk.open });
      parents.push(parent);
      return parent;
    },
    async close() {
      child?.exit();
      for (const run of children.runs) {
        run.exit();
      }
      for (const parent of parents.toReversed()) {
        await parent.emit("session_shutdown", { reason: "quit" });
      }
    },
  };
}

async function exercise(config: Config, f: ReturnType<typeof scenario>, parent: Parent) {
  await parent.emit("session_start", { reason: "startup" });
  const opening = `Q#${config.number};`;
  const wake = `Q#${config.number + 1};`;
  const first = observe(parent.call("spawn", { name: "A", task: opening, wait: true }));
  const child = await f.child();
  await child.stall();
  const { sessionFile } = child.input.agent;
  const original = readFileSync(sessionFile);
  if (config.missing) {
    rmSync(sessionFile);
  }
  const stop = await reorder(
    child,
    async () => parent.call("stop", { name: "A", archive: false }),
    config.first,
    () => f.read().agents[0]?.run?.stop === "quiet",
  );
  const afterExit = f.read();
  const oldWaiter = first.got;
  writeFileSync(sessionFile, original);
  const second = observe(parent.call("send", { to: "A", message: wake, wait: true }));
  const successor = await waitFor(() => f.children.runs[0]);
  successor.start();
  successor.take();
  const done = answer("answer after explicit wake");
  const { run } = successor.input.agent;
  assert(run !== null);
  const inputs = identifiedInputs(sessionFile, new Map([[run.id, run]])).map(({ text }) =>
    inputMarker(text),
  );
  successor.end(done);
  await advance(10);
  const failed = config.first === "failure";
  const final = f.read();
  return [
    ...differs("Stop succeeded", stop.got, { stopped: true }),
    ...differs(
      "first shutdown cause determines latest outcome",
      afterExit.agents[0]?.latestOutcome,
      failed ? failure : stopped,
    ),
    ...differs("first waiter after exit", oldWaiter, failed ? { error: failure.text } : undefined),
    ...differs(
      "only a stopped unread question is held",
      afterExit.messages.map(({ held }) => held),
      failed ? [] : [true],
    ),
    ...differs("successor input order", inputs, failed ? [wake] : [opening, wake]),
    ...differs(
      "first waiter after wake",
      first.got,
      failed ? { error: failure.text } : { text: done.text },
    ),
    ...differs("wake waiter", second.got, { text: done.text }),
    ...differs("no reports to waited senders", parent.reports, []),
    ...differs(
      "one successor drained",
      [f.children.runs.length, final.messages, final.agents[0]?.run],
      [1, [], null],
    ),
  ];
}

async function withScenario(
  body: (f: ReturnType<typeof scenario>, parent: Parent) => Promise<Array<string>>,
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "subagents-shutdown-order-"));
  const f = scenario({ ...state("shutdown-order"), file: join(dir, "parent.jsonl") });
  try {
    return await body(f, await f.open());
  } finally {
    try {
      await f.close();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

export async function shutdownOrderCase(config: {
  first: "failure" | "stop";
  missing: boolean;
  number: number;
}) {
  return withScenario(async (f, parent) => exercise(config, f, parent));
}

const interruption = {
  state: "failed",
  text: "Failed: the run was interrupted. Send a message to continue from its saved session.",
} as const;
const quietStop = { state: "stopped", text: "The user stopped this subagent." } as const;
const terminal = answer("answer already written before the transport failed");
const quit = { reason: "quit" };

const recovery = {
  failure: { first: interruption, latest: interruption, holdEarlier: false },
  close: { first: interruption, latest: interruption, holdEarlier: false },
  "failure-stop": { first: null, latest: quietStop, holdEarlier: true },
  "stop-failure": { first: null, latest: quietStop, holdEarlier: true },
  unacknowledged: { first: interruption, latest: interruption, holdEarlier: false },
  "unacknowledged-stop": { first: null, latest: quietStop, holdEarlier: true },
  terminal: { first: terminal, latest: terminal, holdEarlier: false },
};

type CloseConfig = Parameters<typeof shutdownCloseCase>[0];
type Saved = ReturnType<ReturnType<typeof scenario>["read"]>;

async function beginShutdown(
  parent: Parent,
  child: StalledChild,
  f: ReturnType<typeof scenario>,
  kind: CloseConfig["kind"],
) {
  if (kind === "terminal") {
    await child.finishTranscript(terminal);
    child.fail();
  } else if (kind === "failure" || kind === "failure-stop") {
    await advance(10_000);
    assert(child.stdin.writableEnded, "prompt deadline began shutdown before Stop or quit");
  } else if (kind === "unacknowledged") {
    child.fail();
  }
  if (kind === "failure-stop" || kind === "stop-failure" || kind === "unacknowledged-stop") {
    const stop = observe(parent.call("stop", { name: "A", archive: false }));
    await turn();
    assert.equal(f.read().agents[0]?.run?.stop, "quiet", "Stop saved before helper exited");
    assert.equal(stop.got, undefined, "Stop still waiting for helper exit");
    assert(child.stdin.writableEnded, "helper shutdown began before child reaping");
    if (kind !== "failure-stop") {
      child.fail();
    }
    return stop;
  }
  assert.equal(
    child.stdin.writableEnded,
    kind !== "close",
    "quit starts shutdown only in the close-first trace",
  );
  return undefined;
}

function closeOracle(saved: Saved, config: CloseConfig, extra: string) {
  const { first, latest, holdEarlier } = recovery[config.kind];
  const [agent] = saved.agents;
  assert(agent?.run !== undefined && agent.run !== null);
  const firstQuestion = saved.messages.find(({ id }) => id === agent.run?.first);
  const second = saved.messages.find(({ text }) => inputMarker(text) === extra);
  assert(firstQuestion !== undefined);
  assert.equal(
    second !== undefined,
    config.position !== "none",
    "second question saved before quit",
  );
  const held = [
    ...(first === null ? [firstQuestion] : []),
    ...(holdEarlier && config.position === "before" && second !== undefined ? [second] : []),
  ];
  const reports = [
    ...(!config.wait && first !== null ? [{ id: firstQuestion.id, outcome: first }] : []),
    ...(second !== undefined && !config.extraWait && !held.includes(second)
      ? [{ id: second.id, outcome: interruption }]
      : []),
  ].map(({ id, outcome }) => ({
    id: `report:${id}`,
    text: expectedReportText(agent.conversation, "A", outcome),
  }));
  return {
    agent,
    firstQuestion,
    latest,
    reports,
    held: held.map((message) => ({
      ...message,
      held: true,
      answer: (message === firstQuestion ? config.wait : config.extraWait) ? "wait" : "report",
    })),
  };
}

const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);

async function afterReopen(
  config: CloseConfig,
  f: ReturnType<typeof scenario>,
  expected: ReturnType<typeof closeOracle>,
  wake: string,
) {
  const reopened = await f.open();
  await reopened.emit("session_start", { reason: "resume" });
  const claimed = f.read();
  await advance(10);
  await reopened.settle(false);
  await advance(10);
  const drained = f.read();
  const beforeWake = f.children.runs.length;
  const recoveryReports = reopened.reports.length;
  const next = observe(reopened.call("send", { to: "A", message: wake, wait: true }));
  const [agent] = claimed.agents;
  const successor = await waitFor(() => f.children.runs[0]);
  const { run, sessionFile } = successor.input.agent;
  assert(run !== null && expected.agent.run !== null);
  successor.start();
  successor.take();
  const ids = new Map([
    [expected.agent.run.id, expected.agent.run],
    [run.id, run],
  ]);
  const inputs = identifiedInputs(sessionFile, ids).map(({ id, text }) => ({
    id,
    marker: inputMarker(text),
  }));
  const wakeQuestion = f.read().messages.find(({ text }) => inputMarker(text) === wake);
  assert(wakeQuestion !== undefined);
  const done = answer("answer after reopening and explicit wake");
  successor.end(done);
  await advance(10);
  await reopened.settle(false);
  await advance(10);
  const final = f.read();
  const wakeReports = expected.held
    .filter(({ answer: mode }) => mode === "report")
    .slice(0, 1)
    .map(({ id }) => ({
      id: `report:${id}`,
      text: expectedReportText(expected.agent.conversation, "A", done),
    }));
  return [
    ...differs("recovery saved latest outcome", agent?.latestOutcome, expected.latest),
    ...differs("recovery ended the reservation", agent?.run, null),
    ...differs(
      "saved reports before publishing",
      claimed.messages
        .filter(({ to }) => to.kind === "main")
        .map(({ id, text }) => ({ id, text }))
        .toSorted(byId),
      expected.reports.toSorted(byId),
    ),
    ...differs(
      "reopened reports: count, stable IDs and full text",
      reopened.reports
        .slice(0, recoveryReports)
        .map(({ message }) => ({ id: message.details.id, text: message.content }))
        .toSorted(byId),
      expected.reports.toSorted(byId),
    ),
    ...differs("only Stop-covered unread questions remain saved", drained.messages, expected.held),
    ...differs("held questions did not start a run on reopening", beforeWake, 0),
    ...differs(
      "exact original and successor transcript inputs",
      inputs,
      [
        ...(config.kind === "terminal" ? [expected.firstQuestion] : []),
        ...expected.held,
        wakeQuestion,
      ].map(({ id, text }) => ({ id, marker: inputMarker(text) })),
    ),
    ...differs("later waiter answered", next.got, { text: done.text }),
    ...differs(
      "wake reports: count, stable ID and full text",
      reopened.reports.slice(recoveryReports).map(({ message }) => ({
        id: message.details.id,
        text: message.content,
      })),
      wakeReports,
    ),
    ...differs(
      "one successor drained",
      [f.children.runs.length, final.messages, final.agents[0]?.run],
      [1, [], null],
    ),
  ];
}

async function closeAndRecover(
  config: CloseConfig,
  f: ReturnType<typeof scenario>,
  parent: Parent,
) {
  await parent.emit("session_start", { reason: "startup" });
  const opening = `Q#${config.number};`;
  const extra = `Q#${config.number + 1};`;
  const wake = `Q#${config.number + 2};`;
  const first = observe(parent.call("spawn", { name: "A", task: opening, wait: config.wait }));
  const child = await f.child();
  if (config.kind === "unacknowledged" || config.kind === "unacknowledged-stop") {
    await child.requestBatch();
  } else {
    await child.stall();
  }
  const queue = () =>
    observe(parent.call("send", { to: "A", message: extra, wait: config.extraWait }));
  const before = config.position === "before" ? queue() : undefined;
  await turn();
  const stop = await beginShutdown(parent, child, f, config.kind);
  const second = config.position === "during" ? queue() : before;
  await turn();
  const expected = closeOracle(f.read(), config, extra);
  const file = child.input.agent.sessionFile;
  const transcript = readFileSync(file, "utf8");
  const closed = { done: false };
  const close = parent.emit("session_shutdown", quit).then(() => {
    return Object.assign(closed, { done: true });
  });
  await turn();
  assert(child.stdin.writableEnded, "parent quit joined or began child shutdown");
  assert.equal(closed.done, false, "quit began before child exit and must wait for it");
  child.exit();
  await close;
  const aborted = { error: "It ended without an answer (aborted)." };
  return [
    ...differs(
      "closing parent never writes into the helper transcript",
      readFileSync(file, "utf8"),
      transcript,
    ),
    ...differs("closing parent emitted no reports", parent.reports, []),
    ...differs(
      "Stop completed after exit",
      stop?.got,
      stop === undefined ? undefined : { stopped: true },
    ),
    ...differs("original waiter cancelled on quit", config.wait ? first.got : aborted, aborted),
    ...differs(
      "second waiter cancelled on quit",
      config.extraWait && second !== undefined ? second.got : aborted,
      aborted,
    ),
    ...(await afterReopen(config, f, expected, wake)),
  ];
}

export async function shutdownCloseCase(config: {
  kind: keyof typeof recovery;
  number: number;
  wait: boolean;
  position: "none" | "before" | "during";
  extraWait: boolean;
}) {
  return withScenario(async (f, parent) => closeAndRecover(config, f, parent));
}
