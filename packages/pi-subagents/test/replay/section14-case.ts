import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { vi } from "vitest";
import { startChild } from "../../child-process.ts";
import { TEXT } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import { turn } from "../fixtures/coordinator-host.ts";
import {
  childBranch,
  childInputs,
  deliveryDefects,
  publicationDefects,
  savedQuestionDefects,
  settleQuestion,
} from "../fixtures/delivery-oracle.ts";
import type {
  Disposition,
  Ending,
  Inbox,
  ReportChecks,
  Received,
  Sent,
} from "../fixtures/delivery-oracle.ts";
import { lifecycleHarness, lifecycleModel, recordEnding } from "./settlement-case.ts";

class NoPidChild extends ChildProcess {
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
}

const entry = new URL("../../index.ts", import.meta.url);
const answered = (text: string) => ({ state: "answered", text }) as const;
const launchFailure = { state: "failed", text: TEXT.failed(TEXT.notStarted) } as const;
const outcome = (part: string, result: RunOutcome, unread?: true): Ending => ({
  part,
  outcome: result,
  ...(unread && { unread }),
});

const tick = async (seconds: number) => vi.advanceTimersByTimeAsync(1000 * seconds);
type Question = {
  spawn?: true;
  once?: boolean;
  schema?: boolean;
  wait?: boolean;
  abandon?: boolean;
};

async function submitQuestion(
  f: ReturnType<typeof lifecycleHarness>,
  message: Sent,
  options: Question | undefined,
  conversation: string | undefined,
) {
  const { from, text, wait } = message;
  if (options?.spawn === true) {
    return f.call("spawn", {
      name: "A",
      task: text,
      once: options.once === true,
      wait,
      ...(options.schema === true && { schema: { type: "object" } }),
    });
  }
  const args = { to: "A", message: text, wait };
  return conversation === undefined
    ? f.call("send", args)
    : f.callFrom({ kind: "subagent", name: from, conversation }, args);
}

function scenario(f: ReturnType<typeof lifecycleHarness>) {
  const sent: Array<Sent> = [];
  const main: Array<Received> = [];
  function agent(name: string) {
    const found = f.saved().agents.find((item) => item.name === name);
    assert(found !== undefined, `missing agent ${name}`);
    return found;
  }
  const branch = (name: string) => childInputs(childBranch(agent(name).sessionFile));
  function run(name: string) {
    const found = f.runs.findLast((item) => item.input.agent.name === name);
    assert(found !== undefined, `missing synthetic run for ${name}`);
    return found;
  }
  async function ask(from = "main", options?: Question) {
    const text = `Q#${sent.length + 1};`;
    const wait = options?.wait === true || options?.once === true || options?.schema === true;
    const message: Sent = { text, from, to: "A", wait };
    sent.push(message);
    const result = submitQuestion(
      f,
      message,
      options,
      from === "main" ? undefined : agent(from).conversation,
    );
    if (options?.schema === true || options?.once === true) {
      message.reply = options.schema === true;
      message.task = { reply: message.reply, archive: options.once === true };
    }
    const abandoned = Promise.withResolvers<unknown>();
    const local = options?.abandon === true ? Promise.race([result, abandoned.promise]) : result;
    const completed = local.then((got) => {
      message.got = got;
      return got;
    });
    const until = Date.now() + 2000;
    while (!f.ids.has(text) && Date.now() < until) {
      await turn();
    }
    message.id = f.ids.get(text);
    assert(message.id !== undefined, `${text} not accepted`);
    if (options?.abandon === true) {
      message.cancelled = true;
      abandoned.resolve({ error: TEXT.endedWithoutAnswer("aborted") });
      await completed;
    } else if (!wait) {
      await completed;
    }
    return message;
  }
  async function sibling(name: string, wait = false) {
    const spawned = f.call("spawn", { name, task: `task for ${name}`, wait });
    const until = Date.now() + 2000;
    while (!f.runs.some((item) => item.input.agent.name === name) && Date.now() < until) {
      await turn();
    }
    if (!wait) {
      await spawned;
    }
    const child = run(name);
    child.start();
    return child;
  }
  function score(endings: ReadonlyMap<string, Disposition>, checks: ReportChecks = {}) {
    const owed = new Map(f.saved().messages.map((message) => [message.id, message]));
    main.push(...f.deliver());
    const inboxes = new Map<string, Inbox>([["main", { conversation: "owner", entries: main }]]);
    for (const { name, conversation } of f.saved().agents) {
      inboxes.set(name, { conversation, entries: branch(name) });
    }
    return [
      ...deliveryDefects(sent, endings, inboxes, { ...checks, owed }),
      ...savedQuestionDefects(sent, endings, owed, inboxes),
      ...publicationDefects(f.writes),
    ];
  }
  async function stop(name: string, archive = false) {
    return f.call("stop", { name, archive }).then(
      () => true,
      () => false,
    );
  }
  return { f, sent, agent, branch, run, ask, sibling, score, stop };
}

type Scenario = ReturnType<typeof scenario>;
export type Section14 =
  | {
      kind: "cutoff";
      request: "stop" | "saved-archive" | "failed-archive" | "failed-read" | "cached-read";
      retries: number;
      waited: boolean;
      schema: boolean;
      wake?: boolean;
    }
  | {
      kind: "schema";
      parts: 1 | 2;
      sibling: boolean;
      value: number;
      helperWait?: "live" | "cancelled";
    }
  | {
      kind: "intermediate";
      once: boolean;
      timing: "before-exit" | "after-exit" | "failed-archive";
      waited: boolean;
    }
  | {
      kind: "startup";
      transport: "async-no-pid" | "launcher-throws" | "before-ack";
      schema: boolean;
    }
  | {
      kind: "sibling";
      decision:
        | "archive"
        | "reopen"
        | "reopen-save-fails"
        | "retry"
        | "held-order"
        | "held-order-reopen"
        | "active-retry"
        | "retry-save-fails";
      extra: number;
    };

type Case<K extends Section14["kind"]> = Extract<Section14, { kind: K }>;
type SiblingDecision = Case<"sibling">["decision"];

async function cutoff(s: Scenario, config: Case<"cutoff">) {
  const first = await s.ask("main", { spawn: true, once: true, schema: config.schema });
  await s.ask("main", config.waited ? { wait: true } : undefined);
  const child = s.run("A");
  child.start();
  const answer = { ...answered("completed once"), ...(config.schema && { reply: { done: true } }) };
  const archive = config.request === "saved-archive" || config.request === "failed-archive";
  const failedSave = config.request === "failed-archive";
  const failedRead = config.request === "failed-read";
  if (failedRead) {
    s.f.failRead(child.input.agent.sessionFile);
  } else {
    s.f.rejectSaves(1 + config.retries);
  }
  child.end(answer);
  await turn();
  for (let retry = 0; retry < config.retries; retry += 1) {
    if (failedRead) {
      s.f.failRead(child.input.agent.sessionFile);
    }
    await tick(1);
  }
  s.f.rejectSaves(Number(failedSave));
  if (failedRead || config.request === "cached-read") {
    s.f.failRead(child.input.agent.sessionFile);
  }
  const refusal = await s.f.call("stop", { name: "A", archive }).then(() => undefined, String);
  await tick(4);
  await turn();
  const model = lifecycleModel(s.sent, true);
  model.finish(
    { part: "end", archive: config.request === "saved-archive", stop: true },
    new Map([[first.text, outcome("end", answer)]]),
  );
  const { rejected, rejectedReads } = s.f.stats();
  s.f.clearReadFault();
  assert.equal(
    rejected,
    failedRead ? 0 : 1 + config.retries + Number(failedSave),
    "reached rejected-save budget",
  );
  const defects = [
    ...s.score(model.endings),
    ...mismatch("rejected transcript reads", rejectedReads, failedRead ? 2 + config.retries : 0),
    ...mismatch("late request result", refusal === undefined, !failedSave && !failedRead),
    ...(failedRead
      ? mismatch("late Stop refusal", refusal, "Error: EIO synthetic transcript read")
      : []),
    ...mismatch("one-time archive", s.agent("A").archived, model.archived()),
    ...mismatch("latest outcome", s.agent("A").latestOutcome, answer),
  ];
  if (config.wake === true) {
    defects.push(...(await wakeHeldCutoff(s, model)));
  }
  return defects;
}

async function settleNext(s: Scenario, model: ReturnType<typeof lifecycleModel>, next: Sent) {
  const child = s.run("A");
  const failed = { state: "failed", text: "Failed: wake finished." } as const;
  if (child.live()) {
    child.start();
    child.take();
    child.end(failed);
  }
  model.wake();
  const held = s.sent[1];
  assert(held !== undefined);
  model.finish(
    { part: "wake" },
    new Map([
      [held.text, outcome("wake", failed)],
      [next.text, outcome("wake", failed)],
    ]),
  );
  await turn();
  return s.score(model.endings);
}

const wakeHeldCutoff = async (s: Scenario, model: ReturnType<typeof lifecycleModel>) =>
  settleNext(s, model, await s.ask());

async function failCutoffRequest(
  s: Scenario,
  timing: Case<"intermediate">["timing"],
  answer: RunOutcome,
) {
  const child = s.run("A");
  child.start();
  s.f.rejectSaves(2);
  if (timing === "before-exit") {
    recordEnding(child, answer);
  } else {
    child.end(answer);
    await turn();
  }
  assert.equal(child.live(), timing === "before-exit", "reached target cutoff side of exit");
  const saved = await s.stop("A", timing === "failed-archive");
  assert.equal(saved, false, "cutoff requested while saving fails");
  assert.equal(s.f.stats().rejected, 2, "cutoff and original settlement saves failed");
}

async function intermediateSend(s: Scenario, config: Case<"intermediate">) {
  const first = await s.ask("main", { spawn: true, wait: true, once: config.once });
  await s.ask();
  const answer = answered("answer established before the cutoff");
  await failCutoffRequest(s, config.timing, answer);
  const model = lifecycleModel(s.sent, config.once);
  model.finish({ part: "end", stop: true }, new Map([[first.text, outcome("end", answer)]]));
  const pendingRun = s.agent("A").run?.id;
  const late = await s.ask("main", { wait: config.waited });
  assert(
    pendingRun !== undefined && pendingRun === s.agent("A").run?.id,
    "accepted late input before settlement saved",
  );

  const { disposition } = settleQuestion({ part: "end", onceEnded: config.once });
  if (disposition !== undefined) {
    model.endings.set(late.text, disposition);
  }
  await tick(1);
  await turn();
  if (config.once) {
    const defects = [
      ...mismatch("intermediate once archives", s.agent("A").archived, true),
      ...s.score(model.endings),
    ];
    return [...defects, ...(await wakeHeldCutoff(s, model))];
  }
  return settleNext(s, model, late);
}

async function schemaParts(s: Scenario, config: Case<"schema">) {
  const first = await s.ask("main", { spawn: true, schema: true });
  const other = await s.ask();
  const sibling = config.sibling ? await s.sibling("B") : undefined;
  const helperWait = config.helperWait;
  const siblingWait =
    helperWait === undefined
      ? undefined
      : await s.ask("B", { wait: true, abandon: helperWait === "cancelled" });
  const siblingQuestion = config.sibling ? await s.ask("B") : undefined;
  const child = s.run("A");
  child.start();
  child.take();
  const earlier = answered(`earlier answer ${config.value}`);
  const last = { ...answered(`closing answer ${config.value}`), reply: { value: config.value } };
  if (config.parts === 2) {
    child.part(earlier);
  }
  child.end(last);
  await turn();
  sibling?.take();
  const otherAnswer = config.parts === 1 ? outcome("last", last) : outcome("earlier", earlier);
  const endings = new Map([
    [first.text, outcome("last", last)],
    [other.text, otherAnswer],
  ]);
  for (const question of [siblingWait, siblingQuestion]) {
    if (question !== undefined) {
      endings.set(question.text, otherAnswer);
    }
  }
  return s.score(endings);
}

async function startup(s: Scenario, config: Case<"startup">) {
  if (config.transport !== "before-ack") {
    s.f.setTransport(config.transport);
  }
  const first = await s.ask("main", { spawn: true, once: true, schema: config.schema });
  if (config.transport === "before-ack") {
    s.run("A").exit(launchFailure.text);
  }
  await turn();
  const model = lifecycleModel(s.sent, true);
  model.finish(
    { part: "initial" },
    new Map([[first.text, outcome("initial", launchFailure, true)]]),
  );
  assert.equal(s.f.stats().attempts, 1, "exercised exactly one launch");
  return [
    ...s.score(model.endings),
    ...mismatch("startup archive", s.agent("A").archived, model.archived()),
    ...mismatch("startup run cleared", s.agent("A").run, null),
  ];
}

async function holdOlderReport(s: Scenario) {
  const helper = await s.sibling("C", true);
  const text = `Q#${s.sent.length + 1};`;
  await s.f.callFrom(
    { kind: "subagent", name: "B", conversation: s.agent("B").conversation },
    {
      to: "C",
      message: text,
    },
  );
  const id = s.f.ids.get(text);
  assert(id !== undefined);
  const answer = answered("older report");
  helper.take();
  helper.end(answer);
  await turn();
  assert(await s.stop("B"));
  assert.equal(s.f.saved().messages.find((message) => message.id === `report:${id}`)?.held, true);
  const question: Sent = { id, text, from: "B", to: "C", wait: false };
  return { question, answer };
}

function reopens(decision: SiblingDecision) {
  return (
    decision === "reopen" ||
    decision === "reopen-save-fails" ||
    decision === "held-order-reopen" ||
    decision === "retry-save-fails"
  );
}

async function reopenSibling(s: Scenario, fail: boolean) {
  for (const item of s.sent.filter(({ wait }) => wait)) {
    item.cancelled = true;
  }
  s.f.rejectSaves(Number(fail));
  const recovered = await s.f.reopen(false).then(
    () => true,
    () => false,
  );
  assert.equal(recovered, !fail, "recovery save injection reached");
  const premature = fail ? siblingReportIds(s) : [];
  if (fail) {
    s.f.recover();
  }
  return mismatch("receiver transcript after rejected recovery save", premature, []);
}

async function decideSibling(s: Scenario, decision: SiblingDecision) {
  s.f.rejectSaves(0);
  if (decision === "archive") {
    assert(await s.stop("A", true));
  } else if (decision === "retry-save-fails") {
    s.f.rejectSaves(1);
    await tick(1);
    const rejected = s.f.stats().rejected;
    await reopenSibling(s, false);
    return mismatch("rejected retry decision save", rejected, 2);
  } else if (reopens(decision)) {
    return reopenSibling(s, decision === "reopen-save-fails");
  } else {
    await tick(1);
  }
  return [];
}

const siblingReportIds = (s: Scenario) =>
  s.branch("B").flatMap(({ id }) => (id?.startsWith("report:") === true ? [id] : []));

async function orderedWake(s: Scenario) {
  const beforeWake = siblingReportIds(s);
  const runs = s.f.runs.length;
  s.f.restore(s.agent("B").conversation);
  await turn();
  const restoreOnly = mismatch("restore alone started a run", s.f.runs.length, runs);
  await s.f.call("send", { to: "B", message: "wake archived B" });
  const b = s.run("B");
  b.start();
  b.take();
  return [
    ...restoreOnly,
    ...mismatch("archived held prefix stayed out of transcript before wake", beforeWake, []),
  ];
}

function mismatch(label: string, actual: unknown, expected: unknown) {
  return isDeepStrictEqual(actual, expected)
    ? []
    : [`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`];
}

async function siblingPublication(s: Scenario, config: Case<"sibling">) {
  const first = await s.ask("main", { spawn: true, once: true });
  const receiver = await s.sibling("B");
  await s.ask("B");
  for (let index = 0; index < config.extra; index += 1) {
    await s.ask("B");
  }
  const older =
    config.decision === "held-order" || config.decision === "held-order-reopen"
      ? await holdOlderReport(s)
      : undefined;
  if (config.decision !== "active-retry") {
    assert(await s.stop("B", true));
  }
  const child = s.run("A");
  const answer = answered("one-time answer");
  child.start();
  s.f.rejectSaves(1);
  child.end(answer);
  await turn();
  const premature = siblingReportIds(s);
  assert.equal(s.f.stats().rejected, 1, "reached rejected ending save");
  const decision = await decideSibling(s, config.decision);
  await turn();
  if (config.decision === "active-retry") {
    receiver.take();
  }
  const model = lifecycleModel(s.sent, true);
  model.finish(
    { part: "end", archive: config.decision === "archive", closed: reopens(config.decision) },
    new Map([[first.text, outcome("end", answer)]]),
  );
  const receiverChecks =
    config.decision === "active-retry"
      ? s.score(model.endings)
      : await checkHeldOrder(s, older, model);
  return [
    ...mismatch("receiver transcript after rejected save", premature, []),
    ...decision,
    ...receiverChecks,
  ];
}

async function checkHeldOrder(
  s: Scenario,
  older: Awaited<ReturnType<typeof holdOlderReport>> | undefined,
  model: ReturnType<typeof lifecycleModel>,
) {
  const later = s.sent
    .slice(1)
    .filter(({ text }) => typeof model.endings.get(text) === "object")
    .map(({ text }) => `report:${text}`);
  const expected = [...later];
  const order: Array<NonNullable<ReportChecks["order"]>[number]> = [];
  if (older !== undefined) {
    const before = `report:${older.question.text}`;
    s.sent.push(older.question);
    model.endings.set(older.question.text, outcome("older", older.answer));
    expected.unshift(before);
    order.push(...later.map((after) => ({ name: "B", before, after })));
  }
  const checks: ReportChecks = { order };
  const durable = s.score(model.endings, { ...checks, held: new Map([["B", expected]]) });
  const woken = await orderedWake(s);
  return [...durable, ...woken, ...s.score(model.endings, checks)];
}

async function execute(s: Scenario, config: Section14) {
  switch (config.kind) {
    case "cutoff": {
      return cutoff(s, config);
    }
    case "schema": {
      return schemaParts(s, config);
    }
    case "intermediate": {
      return intermediateSend(s, config);
    }
    case "startup": {
      return startup(s, config);
    }
    case "sibling": {
      return siblingPublication(s, config);
    }
  }
  throw new Error(`Unrecognized section 14 case: ${JSON.stringify(config)}`);
}

export async function section14Case(config: Section14) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "subagents-section14-"));
  const f = lifecycleHarness(dir, (input) =>
    startChild(entry, input, () => {
      const child = new NoPidChild();
      queueMicrotask(() => child.emit("error", new Error("ENOENT synthetic no-PID launch")));
      return child;
    }),
  );
  const s = scenario(f);
  try {
    return await execute(s, config);
  } finally {
    f.rejectSaves(0);
    await f.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}
