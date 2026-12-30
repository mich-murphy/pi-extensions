import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { TestCase } from "@hegeldev/hegel";
import { Hegel } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { childSessions } from "../child-session.ts";
import { SAVED_STATE, TEXT } from "../contract.ts";
import type { RunOutcome, SavedState } from "../contract.ts";
import { stateFile } from "../state.ts";
import { host, state, turn } from "./fixtures/coordinator-host.ts";
import {
  childBranch,
  childInputs,
  deliveryDefects,
  expectedReportText,
  reportObligations,
  inputMarker,
  transcriptEntry,
  retainedBranch,
} from "./fixtures/delivery-oracle.ts";
import type { Disposition, Sent } from "./fixtures/delivery-oracle.ts";
import { fixture, storeFixture } from "./fixtures/run-store.ts";
import { transcriptChildren } from "./fixtures/transcript-child.ts";
import type { TranscriptChild } from "./fixtures/transcript-child.ts";
import { endingCase } from "./replay/ending-case.ts";
import { endingCaseCounts, endingChecks, endingSchedule } from "./replay/ending-generators.ts";
import { recoveryReclaimCase } from "./replay/recovery-reclaim.ts";
import { section14Case } from "./replay/section14-case.ts";
import type { Section14 } from "./replay/section14-case.ts";
import { section14Generators } from "./replay/section14-generators.ts";
import { section15Case } from "./replay/section15-case.ts";
import { section15Generators, section15Regressions } from "./replay/section15-generators.ts";
import { boundaryKinds, lifecycleCase, taskKinds } from "./replay/settlement-case.ts";
import type { Lifecycle, LifecycleEvent } from "./replay/settlement-case.ts";
import { shutdownCloseCase, shutdownOrderCase } from "./replay/shutdown-order.ts";
import { takenPartsCase, unavailableRetryCase } from "./replay/taken-parts.ts";

const operations = [
  "mainToA",
  "mainToB",
  "waitA",
  "abortWaitA",
  "aToB",
  "bToA",
  "aToB",
  "bToA",
  "aToMain",
  "begin",
  "begin",
  "take",
  "take",
  "part",
  "answer",
  "answer",
  "fail",
  "die",
  "stopA",
  "stopB",
  "archiveA",
  "failSave",
  "crash",
  "reopen",
] as const;
type Agent = "A" | "B";
const settle = turn;
const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const signal = () => new AbortController().signal;
const stopped = { state: "stopped", text: TEXT.userStopped } as const;
const interrupted = { state: "failed", text: TEXT.interrupted } as const;
const died = { state: "failed", text: "Failed: it died." } as const;

const failedBeforeStart = (run: TranscriptChild, outcome: RunOutcome, quiet: boolean) =>
  !quiet && !run.started() && outcome.state === "failed";

function obligations(messages: ReadonlyArray<Sent>) {
  const endings = new Map<string, Disposition>();
  let sequence = 0;
  function finish(run: TranscriptChild, outcome: RunOutcome, quiet = false, recovering = false) {
    const part = `part-${++sequence}`;
    for (const text of run.taken.at(-1) ?? []) {
      const marker = inputMarker(text);
      if (marker !== undefined && !endings.has(marker)) {
        endings.set(marker, { part, outcome, ...(quiet && { quiet: true }) });
      }
    }
    const first = inputMarker(run.input.first);
    if (
      first !== undefined &&
      !endings.has(first) &&
      !recovering &&
      failedBeforeStart(run, outcome, quiet)
    ) {
      endings.set(first, { part, outcome, unread: true });
    }
  }
  function cutoff(to: string, disposition: "held" | "withdrawn") {
    for (const message of messages.filter((item) => item.to === to && item.ok !== false)) {
      const previous = endings.get(message.text);
      if (previous === undefined || previous === "held") {
        endings.set(message.text, disposition);
      }
    }
  }
  function release(name: string) {
    for (const item of messages.filter(({ to }) => to === name)) {
      if (endings.get(item.text) === "held") {
        endings.delete(item.text);
      }
    }
  }
  function recover(orphans: ReadonlyArray<TranscriptChild>) {
    for (const run of orphans) {
      finish(run, interrupted, false, true);
    }
    for (const message of messages.filter(({ ok, to }) => ok !== false && to !== "main")) {
      if (!endings.has(message.text)) {
        endings.set(message.text, {
          part: `part-${++sequence}`,
          outcome: interrupted,
          unread: true,
        });
      }
      if (message.wait && message.ok === undefined) {
        message.cancelled = true;
      }
    }
  }
  return { endings, finish, cutoff, release, recover };
}

function watchCommits(messages: ReadonlyArray<Sent>, model: ReturnType<typeof obligations>) {
  const ids = new Map<string, string>();
  const seenReports = new Set<string>();
  const latest = new Map<string, string>();
  const pending = new Map<string, Array<string>>();
  const admitted = new Map<string, number>();
  const prefix = new Map<string, ReadonlyArray<string>>();
  const held = new Map<string, Array<string>>();
  const order: Array<{ name: string; before: string; after: string }> = [];
  function holdReports(name: string) {
    const queue = (pending.get(name) ?? []).toSorted(
      (a, b) => (admitted.get(a) ?? 0) - (admitted.get(b) ?? 0),
    );
    prefix.set(name, queue);
    held.set(
      name,
      queue.filter((key) => key.startsWith("report:")),
    );
  }
  function wake(name: string, after: string) {
    const queue = [...(prefix.get(name) ?? []), after];
    for (const [left, before] of queue.entries()) {
      for (const next of queue.slice(left + 1)) {
        order.push({ name, before, after: next });
      }
    }
    prefix.delete(name);
    held.delete(name);
    model.release(name);
  }
  function wakeForReports({ agents, messages: owed }: SavedState, recovering: boolean) {
    const parked = new Set(
      agents
        .filter(({ archived, run }) => recovering || (archived && run === null))
        .map(({ conversation }) => conversation),
    );
    const expected = new Map(
      reportObligations(messages, model.endings).map(({ message, report }) => [
        `report:${ids.get(message.text)}`,
        { message, outcome: report },
      ]),
    );
    pending.clear();
    for (const { id, from, to, text } of owed) {
      const marker = inputMarker(text);
      if (marker !== undefined && to.kind === "subagent") {
        queued(to.name, marker);
      }
      const report = expected.get(id);
      if (report === undefined || from.kind !== "subagent" || to.kind !== "subagent") {
        continue;
      }
      const { message, outcome } = report;
      if (
        message.from === to.name &&
        message.to === from.name &&
        text === expectedReportText(from.conversation, from.name, outcome)
      ) {
        queuedReport(id, to.name, `report:${message.text}`, parked.has(to.conversation));
      }
    }
  }
  function queued(name: string, key: string) {
    if (!admitted.has(key)) {
      admitted.set(key, admitted.size);
    }
    const queue = pending.get(name) ?? [];
    queue.push(key);
    pending.set(name, queue);
  }
  function queuedReport(id: string, name: string, key: string, parked: boolean) {
    queued(name, key);
    if (parked) {
      holdReports(name);
    }
    if (seenReports.has(id)) {
      return;
    }
    const previous = latest.get(name);
    if (previous !== undefined) {
      order.push({ name, before: previous, after: key });
    }
    latest.set(name, key);
    if (!parked) {
      wake(name, key);
    }
    seenReports.add(id);
  }

  function accept(next: SavedState, recovering: boolean) {
    for (const { id, text } of next.messages) {
      const marker = inputMarker(text);
      if (marker !== undefined && !ids.has(marker)) {
        ids.set(marker, id);
      }
    }
    wakeForReports(next, recovering);
  }
  return { ids, accept, holdReports, wake, order, held };
}

function waitingDefects(waiting: ReadonlySet<Sent>, endings: ReadonlyMap<string, Disposition>) {
  return [...waiting].flatMap(({ text, cancelled, ok }) => {
    const expected = cancelled !== true && endings.get(text) === "held";
    return expected === (ok === undefined) ? [] : [`${text}: wrong pending waiter`];
  });
}

function readInboxes(runs: ReadonlyArray<TranscriptChild>, s: ReturnType<typeof state>) {
  const agents = new Map(runs.map(({ input: { agent } }) => [agent.name, agent]));
  const inboxes = new Map(
    [...agents].map(([name, { conversation, sessionFile }]) => [
      name,
      {
        conversation,
        entries: childInputs(childBranch(sessionFile)),
      },
    ]),
  );
  inboxes.set("main", {
    conversation: s.owner,
    entries: retainedBranch(s.entries, s.leaf).flatMap((entry) => transcriptEntry(entry)),
  });
  return inboxes;
}

async function exercise(trace: ReadonlyArray<(typeof operations)[number]>) {
  const dir = mkdtempSync(join(tmpdir(), "coordinator-"));
  const s = { ...state("owner"), file: join(dir, "parent.jsonl") };
  const { runs, start } = transcriptChildren();
  const disk = storeFixture();
  const messages: Array<Sent> = [];
  const model = obligations(messages);
  const { ids, accept, holdReports, wake, order, held } = watchCommits(messages, model);
  let failures = 0;
  let recovering = false;
  disk.failSaves((content) => {
    if (failures > 0) {
      failures -= 1;
      return true;
    }
    accept(decodeState(content), recovering);
    recovering = false;
    return false;
  });
  const dependencies = { start, sessions: childSessions, openStore: disk.open };
  const waiting = new Set<Sent>();
  const controllers = new Map<Sent, AbortController>();
  let labels = 0;
  const label = (kind: string) => `${kind}#${++labels};`;
  let parent = await host(s, dependencies);
  await parent.emit("session_start", { reason: "startup" });
  const live = (name?: string) =>
    runs.filter((run) => run.live() && (name === undefined || run.input.agent.name === name));

  async function send(from: string, to: string, wait = false) {
    const text = label("Q");
    const message: Sent = { text, from, to, wait };
    if (from === "main") {
      messages.push(message);
      const controller = new AbortController();
      const call = parent.call("send", { to, message: text, wait }, controller.signal).then(
        (got) => {
          message.ok = true;
          message.got = got;
          return undefined;
        },
        () => {
          message.ok = false;
        },
      );
      if (wait) {
        waiting.add(message);
        controllers.set(message, controller);
        await settle();
      } else {
        await call;
      }
      if (message.ok !== false) {
        wake(to, text);
      }
      return;
    }
    const sender = live(from).find((run) => run.started());
    if (sender === undefined) {
      return;
    }
    messages.push(message);
    message.ok = await sender.input
      .onRequest({ action: "send", args: { to, message: text } }, signal())
      .then(
        (answer) => !("error" in answer),
        () => false,
      );
    if (message.ok) {
      wake(to, text);
    }
  }
  async function stop(name: Agent, archive: boolean) {
    const [run] = live(name);
    if (!archive) {
      holdReports(name);
    }
    const saved = await parent.call("stop", { name, archive }).then(
      () => true,
      () => false,
    );
    if (run !== undefined) {
      model.finish(run, stopped, true);
    }
    if (saved || run !== undefined) {
      model.cutoff(name, archive && saved ? "withdrawn" : "held");
    }
  }
  async function open(reason: "crash" | "reopen") {
    const old = parent;
    const orphans = live();
    model.recover(orphans);
    if (reason === "crash") {
      disk.expire(stateFile(s.file, s.owner));
    } else {
      await old.emit("session_shutdown", { reason: "quit" });
    }
    s.idle = true;
    parent = await host(s, dependencies);
    recovering = true;
    await parent.emit("session_start", { reason: "resume" });
    await settle();
    for (const run of orphans) {
      run.exit();
    }
    if (reason === "crash") {
      await old.emit("session_shutdown", { reason: "quit" });
    }
  }
  const parted = new Set<TranscriptChild>();
  function end(run: TranscriptChild | undefined, outcome: RunOutcome) {
    if (run !== undefined) {
      model.finish(run, outcome);
      run.end(outcome);
    }
  }
  const steps: Record<(typeof operations)[number], () => Promise<void> | void> = {
    mainToA: async () => send("main", "A"),
    mainToB: async () => send("main", "B"),
    waitA: async () => send("main", "A", true),
    abortWaitA() {
      for (const [message, controller] of controllers) {
        if (message.ok === undefined && !controller.signal.aborted) {
          message.cancelled = true;
          controller.abort();
        }
      }
    },
    aToB: async () => send("A", "B"),
    bToA: async () => send("B", "A"),
    aToMain: async () => send("A", "main"),
    begin() {
      live()
        .find((run) => !run.started())
        ?.start();
    },
    take() {
      live()
        .find((run) => run.started() && run.held.length > 0)
        ?.take();
    },
    part() {
      const run = live().find((item) => item.started() && !parted.has(item));
      if (run !== undefined) {
        const outcome = { state: "answered", text: label("R") } as const;
        model.finish(run, outcome);
        run.part(outcome);
        parted.add(run);
      }
    },
    answer() {
      end(
        live().find((run) => run.started()),
        { state: "answered", text: label("R") },
      );
    },
    fail() {
      end(
        live().find((run) => run.started()),
        { state: "failed", text: label("F") },
      );
    },
    die() {
      const [run] = live();
      if (run !== undefined) {
        model.finish(run, died);
        run.exit(died.text);
      }
    },
    stopA: async () => stop("A", false),
    stopB: async () => stop("B", false),
    archiveA: async () => stop("A", true),
    failSave() {
      failures = 1;
    },
    crash: async () => open("crash"),
    reopen: async () => open("reopen"),
  };
  async function after() {
    await settle();
    for (const [name, group] of Map.groupBy(live(), (run) => run.input.agent.name)) {
      assert(group.length <= 1, `${name} has ${group.length} processes`);
    }
    if (!s.idle) {
      await parent.settle(false);
    }
  }
  try {
    for (const name of ["A", "B"]) {
      const text = label("Q");
      messages.push({ text, from: "main", to: name, wait: false, ok: true });
      await parent.call("spawn", { name, task: text });
      await settle();
    }
    for (const operation of trace) {
      await steps[operation]();
      await after();
    }
    failures = 0;
    const deadline = Date.now() + 6000;
    const file = stateFile(s.file, s.owner);
    for (;;) {
      for (const run of live()) {
        run.start();
        run.take();
        end(run, { state: "answered", text: label("R") });
      }
      await after();
      const { agents } = decodeState(readFileSync(file, "utf8"));
      if (agents.every(({ run }) => run === null) && live().length === 0) {
        await parent.settle(false);
        break;
      }
      assert(Date.now() < deadline, "child runs never settled");
      await setTimeout(20);
    }
    const owed = new Map(
      decodeState(readFileSync(file, "utf8")).messages.map((message) => [message.id, message]),
    );
    const lostHeld = messages.filter(
      ({ text }) =>
        model.endings.get(text) === "held" && owed.get(ids.get(text) ?? "")?.held !== true,
    );
    const scored = messages.map((message) => ({ ...message, id: ids.get(message.text) }));
    return [
      ...deliveryDefects(scored, model.endings, readInboxes(runs, s), { order, held, owed }),
      ...lostHeld.map(({ text }) => `${text}: held obligation was not saved`),
      ...waitingDefects(waiting, model.endings),
    ];
  } finally {
    failures = 0;
    for (const run of live()) {
      run.exit();
    }
    await parent.emit("session_shutdown", { reason: "quit" });
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("coordinator properties", () => {
  test(
    "every accepted message is delivered once and every obligation ends",
    async () => {
      const cases = 60;
      await new Hegel(async (tc) => {
        const trace = tc.draw(arrays(sampledFrom(operations), { maxSize: 40 }));
        await expect(exercise(trace)).resolves.toStrictEqual([]);
      })
        .settings(propertySettings(cases))
        .run();
    },
    propertyTimeout(180_000, 60),
  );

  test(
    "a held prefix is a valid resting state and is read before the next input",
    async () => {
      await new Hegel(async (tc) => {
        const words = tc.draw(
          arrays(sampledFrom(["red", "green", "blue"]), { minSize: 1, maxSize: 10 }),
        );
        const f = fixture();
        try {
          const parent = await f.open();
          await parent.call("spawn", { name: "A", task: "initial" });
          const original = await f.at(0);
          const text = words.map((word, index) => `[${index}] ${word}`);
          for (const message of text) {
            await parent.call("send", { to: "A", message });
          }
          await parent.call("stop", { name: "A" });
          await expect(parent.call("answer", { name: "A" })).resolves.toMatchObject({
            state: "stopped",
          });
          expect(f.runs).toHaveLength(1);
          const held = ["initial", ...text];
          expect(original.taken.flat()).toStrictEqual([]);
          await parent.call("send", { to: "A", message: "fresh" });
          const resumed = await f.at(1);
          resumed.start();
          resumed.take();
          expect(resumed.taken.flat().map((body) => body.split("\n").at(-1))).toStrictEqual([
            ...held,
            "fresh",
          ]);
        } finally {
          await f.close();
        }
      })
        .settings(propertySettings(40))
        .run();
    },
    propertyTimeout(60_000, 40),
  );

  test.each([
    [
      "mixed",
      [
        "begin",
        "begin",
        "aToB",
        "take",
        "answer",
        "bToA",
        "begin",
        "take",
        "answer",
        "begin",
        "failSave",
        "answer",
        "waitA",
        "begin",
        "crash",
        "mainToA",
        "begin",
        "archiveA",
        "mainToA",
        "begin",
        "answer",
      ],
    ],
    [
      "an archived sibling report survives a failed save and restore",
      ["begin", "aToB", "archiveA", "begin", "take", "failSave", "answer", "mainToA"],
    ],
    ["a clean stop holds work across reopen", ["stopA", "reopen", "mainToA"]],
    [
      "a held wait remains silent after reopening and wake",
      ["begin", "waitA", "stopA", "reopen", "mainToA"],
    ],
    ["an aborted wait leaves the initial task's report owed", ["waitA", "abortWaitA"]],
    [
      "a cancelled waiter leaves the other question’s report owed",
      ["begin", "part", "waitA", "mainToA", "abortWaitA", "take", "answer"],
    ],
    [
      "a stopped prefix preserves the order of a question, a sibling report and its wake-up",
      ["begin", "aToB", "begin", "take", "mainToA", "part", "answer", "answer", "stopA", "mainToA"],
    ],
    [
      "a stopped sibling report can remain durably held",
      ["begin", "aToB", "begin", "take", "answer", "answer", "stopA"],
    ],
    [
      "a cancelled wait alone owes no report",
      ["begin", "part", "waitA", "abortWaitA", "take", "answer"],
    ],
    [
      "a live wait leaves one shared report for two non-waited questions",
      ["begin", "part", "waitA", "mainToA", "mainToA", "take", "answer"],
    ],
    [
      "a wait cancelled before a stop remains silent after reopening",
      ["begin", "waitA", "abortWaitA", "stopA", "reopen", "mainToA"],
    ],
    [
      "a wait cancelled before a stop owes no report without reopening",
      ["begin", "waitA", "abortWaitA", "stopA", "mainToA"],
    ],
    ["a failed archive save leaves unread work held", ["failSave", "archiveA"]],
    ["a failed save of an acknowledgement", ["crash", "failSave"]],
    ["an interrupted report remains held on reopen", ["begin", "aToB", "failSave", "crash"]],
    ["archive withdraws an unread message", ["begin", "mainToA", "archiveA", "mainToA"]],
    ["a failed save as a run ends", ["begin", "failSave", "answer"]],
    ["a failure reported to each message", ["begin", "mainToA", "mainToA", "take", "fail"]],
    ["each part answers its own messages", ["begin", "begin", "part", "bToA", "take", "answer"]],
    [
      "a parted answer to main and then a second question",
      ["begin", "part", "mainToA", "take", "answer"],
    ],
  ] as const)("fixed trace: %s", async (_name, trace) => {
    await expect(exercise(trace)).resolves.toStrictEqual([]);
  });
});

function lifecycleConfig(tc: TestCase): Lifecycle {
  return {
    task: tc.draw(sampledFrom(taskKinds)),
    wait: tc.draw(booleans()),
    queued: tc.draw(arrays(booleans(), { maxSize: 3 })),
    cancel: tc.draw(booleans()),
  };
}

type LifecycleGenerator = readonly [
  string,
  (tc: TestCase) => Lifecycle,
  (tc: TestCase) => LifecycleEvent,
];
const lifecycleGenerators: ReadonlyArray<LifecycleGenerator> = [
  [
    "startup cutoffs",
    lifecycleConfig,
    (tc) => ({ kind: "boundary", event: tc.draw(sampledFrom(boundaryKinds)) }),
  ],
  [
    "closing during one-time startup",
    (tc) => ({ ...lifecycleConfig(tc), task: tc.draw(sampledFrom(["once", "both"])) }),
    (tc) => ({ kind: "boundary", event: tc.draw(sampledFrom(["quit", "crash"])) }),
  ],
  [
    "transport and model on wake",
    lifecycleConfig,
    (tc) => ({
      kind: "wake",
      event: tc.draw(sampledFrom(["normal", "model-missing", "launcher-throws"])),
      wait: tc.draw(booleans()),
    }),
  ],
  [
    "a failed launch of a recovered one-time task",
    (tc) => ({ ...lifecycleConfig(tc), task: tc.draw(sampledFrom(["once", "both"])) }),
    (tc) => ({ kind: "wake", event: "launcher-throws", wait: tc.draw(booleans()) }),
  ],
  [
    "structured waits stay silent after reopening and wake",
    (tc) => ({ ...lifecycleConfig(tc), task: tc.draw(sampledFrom(["schema", "both"])) }),
    (tc) => ({ kind: "wake", event: "normal", wait: tc.draw(booleans()) }),
  ],
  [
    "unread questions after an automatic archive",
    (tc) => ({ ...lifecycleConfig(tc), task: tc.draw(sampledFrom(["once", "both"])) }),
    () => ({ kind: "end", event: "answer", stop: false, take: false }),
  ],
  [
    "waiter failures with save retries",
    (tc) => ({ ...lifecycleConfig(tc), task: "plain", wait: true, cancel: false }),
    (tc) => ({
      kind: "save-race",
      failures: tc.draw(integers({ minValue: 1, maxValue: 3 })),
      event: tc.draw(sampledFrom(["stop", "archive", "second-stop"])),
    }),
  ],
  [
    "recorded outcomes and unread follow-up",
    lifecycleConfig,
    (tc) => ({
      kind: "end",
      event: tc.draw(sampledFrom(["provider", "answer", "failure"])),
      stop: tc.draw(booleans()),
      take: tc.draw(booleans()),
    }),
  ],
];

describe("section 13 settlement", () => {
  test.each(lifecycleGenerators)(
    "generates %s",
    async (_name, configOf, eventOf) => {
      await new Hegel(async (tc) => {
        const config = configOf(tc);
        const event = eventOf(tc);
        const observation = await lifecycleCase(config, event);
        assert.deepEqual(observation.defects, [], JSON.stringify({ config, event }));
      })
        .settings(propertySettings(35))
        .run();
    },
    propertyTimeout(90_000, 35),
  );
});

describe("section 14 settlement", () => {
  test.each(section14Generators)(
    "generates %s",
    async (_name, configOf) => {
      await new Hegel(async (tc) => {
        const config = configOf(tc);
        assert.deepEqual(await section14Case(config), [], JSON.stringify(config));
      })
        .settings(propertySettings(35))
        .run();
    },
    propertyTimeout(90_000, 35),
  );

  const regressions: ReadonlyArray<Section14> = [
    { kind: "cutoff", request: "stop", retries: 0, waited: false, schema: false },
    { kind: "schema", parts: 2, sibling: false, value: 0 },
    { kind: "startup", transport: "async-no-pid", schema: false },
    { kind: "intermediate", timing: "after-exit", once: true, waited: false },
    { kind: "intermediate", timing: "after-exit", once: false, waited: false },
    { kind: "sibling", decision: "archive", extra: 0 },
  ];
  test.each(regressions)("fixed trace: $kind", async (config) => {
    await expect(section14Case(config)).resolves.toStrictEqual([]);
  });
});

describe("section 15 independent settlement", () => {
  test.each(section15Generators)(
    "generates %s",
    async (_name, generate) => {
      await new Hegel(async (tc) => {
        const config = generate(tc);
        const { defects } = await section15Case(config);
        assert.deepEqual(defects, [], JSON.stringify(config));
      })
        .settings(propertySettings(35))
        .run();
    },
    propertyTimeout(90_000, 35),
  );

  test.each(section15Regressions)("fixed trace: %s", async (_name, config) => {
    await expect(section15Case(config)).resolves.toMatchObject({ defects: [] });
  });
});

describe("section 15 run-only report policy", () => {
  test.each(section15Generators)(
    "checks %s",
    async (_name, generate) => {
      await new Hegel(async (tc) => {
        const config = generate(tc);
        const { policy } = await section15Case(config);
        assert.deepEqual(policy, [], JSON.stringify(config));
      })
        .settings(propertySettings(35))
        .run();
    },
    propertyTimeout(90_000, 35),
  );
});

describe("section 16 unfinished ending", () => {
  test.each(endingChecks)(
    "preserves %s",
    async (check) => {
      await new Hegel(async (tc) => {
        const config = endingSchedule(tc, check);
        const { defects } = await endingCase(config);
        assert.deepEqual(Object.values(defects).flat(), [], JSON.stringify(config));
      })
        .settings(propertySettings(endingCaseCounts[check]))
        .run();
    },
    propertyTimeout(60_000, 90),
  );
});

const retryLabel = integers({ minValue: 1, maxValue: 1000 });
const steerBatch = arrays(booleans(), { maxSize: 4 });
const recoveryTransitions = (
  [
    [true, "intact"],
    [true, "move"],
    [true, "replace"],
    [false, "intact"],
    [false, "append"],
    [false, "move"],
    [false, "replace"],
  ] as const
).flatMap(([ended, change]) =>
  (["save", "later read"] as const).map((fault) => [fault, ended, change] as const),
);

async function boundaryProperty(body: (tc: TestCase) => Promise<void>) {
  return new Hegel(body).settings(propertySettings(12)).run();
}

describe("section 17", () => {
  test.each(recoveryTransitions)(
    "reclaims after %s; ended=%s; change=%s",
    async (fault, ended, change) => {
      await boundaryProperty(async (tc) => {
        const config = { fault, ended, change, label: tc.draw(retryLabel) };
        assert.deepEqual(await recoveryReclaimCase(config), [], JSON.stringify(config));
      });
    },
  );

  test.each(["readable", "missing", "foreign"] as const)(
    "settles each taken part after a %s first read and rejected save",
    async (initial) => {
      await boundaryProperty(async (tc) => {
        const config = { initial, label: tc.draw(retryLabel), extra: tc.draw(steerBatch) };
        assert.deepEqual(await takenPartsCase(config), [], JSON.stringify(config));
      });
    },
  );

  test.each(["missing", "foreign"] as const)("reads again when still %s", async (initial) => {
    await boundaryProperty(async (tc) => {
      const extra = tc.draw(steerBatch);
      assert.deepEqual(
        await unavailableRetryCase(initial, extra),
        [],
        JSON.stringify({ initial, extra }),
      );
    });
  });

  test.each([
    ["failure", true],
    ["failure", false],
    ["stop", true],
    ["stop", false],
  ] as const)("shutdown starts with %s; missing=%s", async (first, missing) => {
    await boundaryProperty(async (tc) => {
      const config = { first, missing, number: tc.draw(retryLabel) };
      assert.deepEqual(await shutdownOrderCase(config), [], JSON.stringify(config));
    });
  });

  const anyPosition = sampledFrom(["none", "before", "during"] as const);
  test.each([
    ["failure", anyPosition],
    ["close", sampledFrom(["none", "before"] as const)],
    ["failure-stop", anyPosition],
    ["stop-failure", anyPosition],
    ["unacknowledged", anyPosition],
    ["unacknowledged-stop", anyPosition],
    ["terminal", anyPosition],
  ] as const)("quit before child exit: %s", async (kind, positions) => {
    await boundaryProperty(async (tc) => {
      const config = {
        kind,
        number: tc.draw(retryLabel),
        wait: tc.draw(booleans()),
        position: tc.draw(positions),
        extraWait: tc.draw(booleans()),
      };
      assert.deepEqual(await shutdownCloseCase(config), [], JSON.stringify(config));
    });
  });

  test("only the already-taken report can recur after a successful missing-evidence save", async () => {
    await boundaryProperty(async (tc) => {
      const config = {
        stage: "exiting",
        first: "report",
        ending: "answer",
        taken: true,
        queuedReport: true,
        preQuestions: tc.draw(steerBatch),
        actions: [{ kind: tc.draw(sampledFrom(["move", "replace"] as const)), fail: false }],
      } as const;
      const { defects } = await endingCase(config);
      assert.deepEqual(Object.values(defects).flat(), [], JSON.stringify(config));
    });
  });

  test("keeps questions and reports in one input order", async () => {
    await boundaryProperty(async (tc) => {
      const config = {
        stage: "read",
        first: "question",
        ending: "answer",
        taken: true,
        queuedReport: false,
        preQuestions: [tc.draw(booleans()), ...tc.draw(steerBatch)],
        actions: [
          { kind: "report", fail: false },
          { kind: "wait", fail: false },
        ],
      } as const;
      const { defects } = await endingCase(config);
      assert.deepEqual(Object.values(defects).flat(), [], JSON.stringify(config));
    });
  });
});
