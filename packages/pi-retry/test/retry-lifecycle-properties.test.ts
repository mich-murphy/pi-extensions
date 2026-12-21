import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import { registerRetry } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";

const RETRY_TYPE = "retry";
const LEGACY_RETRY_TYPE = "auto-resume";
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
const MINUTE = 60_000;
const round = (epoch: number) => Math.ceil(epoch / MINUTE) * MINUTE;
const CONNECTION_ERROR = "Connection error.";
const reasons = ["usage", "transient"] as const;
type Reason = (typeof reasons)[number];
type Host = ReturnType<typeof fakePi>;
type Marker = Host["sent"][number];

function host(mode: "tui" | "rpc", windowMinutes = 120, delayMinutes = 1) {
  const pi = fakePi(mode, {
    piRetry: { transient: { delaysMinutes: [delayMinutes], windowMinutes } },
  });
  registerRetry(pi.pi, pi.deps);
  return pi;
}

function fail(pi: Host, reason: Reason, due: number) {
  pi.startRun();
  if (reason === "usage") {
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: due });
  }
  return pi.settle("error", [assistantEntry("failed", "error", CONNECTION_ERROR)]);
}

function marker(reason: Reason, reset: number, attempt: number): Marker {
  const content =
    reason === "usage"
      ? `Retried after the usage limit reset at t+${String(round(reset) / MINUTE)}m`
      : `Retried after a transient provider error (attempt ${String(attempt)})`;
  return {
    message: { customType: RETRY_TYPE, display: true, content },
    options: { triggerTurn: true },
  };
}

function checkWait(pi: Host, pending: boolean, sent: ReadonlyArray<Marker>): void {
  assert.deepStrictEqual(pi.sent, sent, "exact retry submissions");
  assert.equal(pi.timerCount(), Number(pending), "active retry timers");
  assert.equal(pi.widgetText(RETRY_TYPE) !== undefined, pending, "wait widget visibility");
}

function lifecycle(pi: Host, start: number) {
  const sent: Array<Marker> = [];
  let now = start;
  let attempt = 0;
  let pending: { due: number; marker: Marker } | undefined;
  pi.advanceTo(now);

  return {
    acquire(reason: Reason, delay: number) {
      const reset = now + delay;
      const due = reason === "usage" ? round(reset) : reset;
      attempt = reason === "transient" ? attempt + 1 : 0;
      assert.ok(fail(pi, reason, reset), "retry wait acquired");
      pending = { due, marker: marker(reason, reset, attempt) };
      checkWait(pi, true, sent);
      return due;
    },
    tick(at: number, idle: boolean) {
      now = at;
      pi.setIdle(idle);
      pi.advanceTo(at);
      if (pending !== undefined && at >= pending.due && idle) {
        sent.push(pending.marker);
        pending = undefined;
      }
      checkWait(pi, pending !== undefined, sent);
    },
    cancel() {
      pending = undefined;
      checkWait(pi, false, sent);
    },
  };
}

function duration(tc: TestCase): number {
  return tc.draw(integers({ minValue: 1, maxValue: MINUTE }));
}

const WINDOW_MS = 120 * MINUTE;

function usageDelay(tc: TestCase, long: boolean): number {
  return long
    ? tc.draw(integers({ minValue: WINDOW_MS + 1, maxValue: MAX_WAIT_MS }))
    : duration(tc);
}

const resumeLabels = [
  "busy-at-due",
  "first-idle-tick",
  "usage-usage",
  "usage-transient",
  "transient-usage",
  "transient-transient",
  "transient-after-long-usage",
] as const;

async function assertLifecycle() {
  await reachRun(propertySettings(65), resumeLabels, (tc, hit) => {
    const sequence = tc.draw(arrays(sampledFrom(reasons), { minSize: 2, maxSize: 4 }));
    const run = lifecycle(host(tc.draw(sampledFrom(["tui", "rpc"]))), duration(tc));
    tc.note(`successive run failures: ${sequence.join(", ")}`);
    let previous: Reason | undefined;
    let longUsage = false;
    for (const reason of sequence) {
      if (reason === "transient" && longUsage) {
        hit("transient-after-long-usage");
      }
      longUsage = reason === "usage" && tc.draw(booleans());
      const due = run.acquire(reason, reason === "usage" ? usageDelay(tc, longUsage) : MINUTE);
      const busy = tc.draw(booleans());
      run.tick(due - 1, true);
      run.tick(due, !busy);
      if (busy) {
        hit("busy-at-due");
      }
      run.tick(due + (busy ? duration(tc) : 0), true);
      hit("first-idle-tick");
      run.tick(due + MINUTE, true);
      if (previous !== undefined) {
        hit(`${previous}-${reason}`);
      }
      previous = reason;
    }
  });
}

function waitBeforeSettlement(): Host {
  const pi = host("rpc", 1);
  pi.startRun();
  pi.setIdle(false);
  assert.ok(pi.beforeSettle("error", [assistantEntry("failed", "error", CONNECTION_ERROR)]));
  checkWait(pi, true, []);
  pi.advanceTo(MINUTE);
  checkWait(pi, true, []);
  pi.setIdle(true);
  pi.advanceTo(MINUTE);
  checkWait(pi, true, []);
  return pi;
}

const pairings = [
  { label: "alias", failedProvider: "claude", noticeProvider: "claude-sdk", matches: true },
  { label: "alias-reverse", failedProvider: "claude-sdk", noticeProvider: "claude", matches: true },
  { label: "same-generic", failedProvider: "generic", noticeProvider: "generic", matches: true },
  { label: "unscoped", failedProvider: "generic", noticeProvider: undefined, matches: true },
  {
    label: "mismatch-retryable",
    failedProvider: "generic",
    noticeProvider: "claude",
    matches: false,
  },
] as const;
const noticeSources = [
  "current",
  "replace-notice",
  "malformed-replaces",
  "old-turn",
  "old-run",
] as const;
const noticeLabels = [
  ...pairings.map(({ label }) => label),
  ...noticeSources,
  "aborted-with-error",
  "stale-suppresses",
  "far-suppresses",
] as const;

function drawNoticeTrace(tc: TestCase) {
  const pairing = tc.draw(sampledFrom(pairings));
  const source = tc.draw(sampledFrom(noticeSources));
  const now = tc.draw(integers({ minValue: 1000, maxValue: 10_000_000 }));
  const delta = tc.draw(
    sampledFrom([-2 * MINUTE - 1, -2 * MINUTE, -1, 0, 1, MAX_WAIT_MS, MAX_WAIT_MS + 1]),
  );
  const outcome = tc.draw(
    sampledFrom(["error", "error", "error", "aborted", "completed"] as const),
  );
  const tail = tc.draw(sampledFrom(["error", "error", "error", "user", "stop"] as const));
  return { pairing, source, now, delta, outcome, tail };
}

type NoticeTrace = ReturnType<typeof drawNoticeTrace>;

function publishTrace(pi: Host, { source, pairing, now, delta }: NoticeTrace): void {
  pi.startRun();
  if (source === "replace-notice") {
    pi.publish(USAGE_LIMIT_CHANNEL, { provider: "irrelevant", resetsAt: now + 2 });
  }
  if (source === "current" || source === "replace-notice") {
    const { noticeProvider } = pairing;
    const reset = { resetsAt: now + delta };
    pi.publish(
      USAGE_LIMIT_CHANNEL,
      noticeProvider === undefined ? reset : { ...reset, provider: noticeProvider },
    );
    return;
  }
  pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: now + 2 });
  ({
    "old-turn": () => {
      pi.startTurn();
    },
    "old-run": () => {
      pi.startRun();
    },
    "malformed-replaces": () => {
      pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: "not an epoch" });
    },
  })[source]();
}

function expectedNoticeWait({
  outcome,
  tail,
  source,
  pairing,
  delta,
}: NoticeTrace): Reason | undefined {
  if (outcome !== "error" || tail !== "error") {
    return undefined;
  }
  if (source !== "current" && source !== "replace-notice") {
    return "transient";
  }
  return pairing.matches && delta >= -2 * MINUTE && delta <= MAX_WAIT_MS ? "usage" : undefined;
}

function omission(id: string) {
  return { entries: [{ type: "context_edit", targetId: id, replacement: null }] };
}

function checkNoticeTrace(pi: Host, trace: NoticeTrace, lateReset: boolean): void {
  pi.advanceTo(trace.now);
  publishTrace(pi, trace);
  pi.endTurn();
  if (lateReset) {
    pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: trace.now + 2 });
  }
  const { tail, outcome, pairing } = trace;
  const entry =
    tail === "user"
      ? userEntry("latest")
      : assistantEntry("latest", tail, CONNECTION_ERROR, pairing.failedProvider);
  const expected = expectedNoticeWait(trace);
  const result = pi.settle(outcome, [assistantEntry("earlier", "error", CONNECTION_ERROR), entry]);
  assert.deepStrictEqual(result, expected === undefined ? undefined : omission("latest"));
  checkWait(pi, expected !== undefined, []);
  assert.deepStrictEqual(pi.appended, []);
  assert.equal(pi.notifications.length, Number(expected !== undefined));
  if (expected !== undefined) {
    const prefix = expected === "usage" ? "Usage limit reached." : "Provider error.";
    assert.ok(
      pi.notifications[0]?.message.startsWith(prefix) === true,
      `expected a ${expected} wait: ${JSON.stringify(pi.notifications)}`,
    );
  }
  assert.equal(
    pi.settle("error", [assistantEntry("reused", "error")]),
    undefined,
    "must consume the notice on first settle",
  );
  pi.startRun();
  assert.equal(
    pi.settle("error", [assistantEntry("next-run", "error")]),
    undefined,
    "must not reuse the previous notice",
  );
  checkWait(pi, false, []);
}

function markCurrentNotice(
  pairing: NoticeTrace["pairing"],
  delta: number,
  hit: Hit<(typeof noticeLabels)[number]>,
): void {
  if (delta >= -2 * MINUTE && delta <= MAX_WAIT_MS) {
    hit(pairing.label);
  }
  if (!pairing.matches) {
    return;
  }
  if (delta < -2 * MINUTE) {
    hit("stale-suppresses");
  }
  if (delta > MAX_WAIT_MS) {
    hit("far-suppresses");
  }
}

async function assertNotice() {
  await reachRun(propertySettings(150), noticeLabels, (tc, hit) => {
    const trace = drawNoticeTrace(tc);
    tc.note(JSON.stringify(trace));
    const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
    checkNoticeTrace(host(mode), trace, false);
    checkNoticeTrace(host(mode), trace, true);
    const { tail, outcome, pairing, source, delta } = trace;
    if (tail !== "error") {
      return;
    }
    if (outcome === "aborted") {
      hit("aborted-with-error");
    }
    if (outcome !== "error") {
      return;
    }
    hit(source);
    if (source !== "current" && source !== "replace-notice") {
      return;
    }
    markCurrentNotice(pairing, delta, hit);
  });
}

function metadata(id: string): ProjectedSessionEntry {
  return {
    sourceEntry: {
      type: "custom",
      id,
      parentId: null,
      timestamp: "",
      customType: "fixture-metadata",
      data: id,
    },
    messages: [],
  };
}

function customMessage(customType: string, text: string): AgentMessage {
  return { role: "custom", customType, content: text, display: true, timestamp: 0 };
}

const contextLabels = [
  "old-error-remains",
  "non-conversational-suffix",
  "marker-adjacent-to-custom",
  "newer-user-prevents-omission",
  "already-omitted-failure",
] as const;

async function assertContext() {
  await reachRun(propertySettings(65), contextLabels, (tc, hit) => {
    const id = String(tc.draw(integers({ minValue: 0, maxValue: 10_000_000 })));
    const newerUser = tc.draw(booleans());
    const omitted = tc.draw(booleans());
    const decorations = tc.draw(
      arrays(sampledFrom([RETRY_TYPE, LEGACY_RETRY_TYPE, "other"]), { maxSize: 6 }),
    );
    tc.note(
      `history ${id}; newer user=${String(newerUser)}; omitted=${String(omitted)}; custom types=${decorations.join(",")}`,
    );
    const pi = host("rpc");
    const old = assistantEntry(`old-${id}`, "error", CONNECTION_ERROR);
    const latest = assistantEntry(`latest-${id}`, "error", CONNECTION_ERROR);
    const history = [old, userEntry(`user-${id}`), omitted ? { ...latest, messages: [] } : latest];
    if (newerUser) {
      history.push(userEntry(`newer-${id}`));
    }
    history.push(metadata(`metadata-${id}`));
    pi.startRun();
    assert.deepStrictEqual(
      pi.settle("error", history),
      newerUser || omitted ? undefined : omission(latest.sourceEntry.id),
    );
    checkWait(pi, !newerUser && !omitted, []);
    if (newerUser) {
      hit("newer-user-prevents-omission");
    } else {
      hit(omitted ? "already-omitted-failure" : "non-conversational-suffix");
    }
    const custom = customMessage("other", "keep this adjacent custom message");
    const adjacent = [
      customMessage(RETRY_TYPE, "current marker"),
      custom,
      customMessage(LEGACY_RETRY_TYPE, "legacy marker"),
    ];
    const trailing = decorations.map((type, index) => ({
      type,
      message: customMessage(type, `custom-${String(index)}`),
    }));
    const expected = [
      ...old.messages,
      custom,
      ...trailing.filter(({ type }) => type === "other").map(({ message }) => message),
    ];
    const context = [...old.messages, ...adjacent, ...trailing.map(({ message }) => message)];
    const before = [...context];
    assert.deepStrictEqual(pi.context(context), { messages: expected });
    assert.deepStrictEqual(context, before, "context filtering does not remove transcript records");
    hit("old-error-remains");
    hit("marker-adjacent-to-custom");
  });
}

describe("retry lifecycle properties", () => {
  test("a long usage wait catches up on the first check after wall time passes reset", () => {
    assertHegel(propertySettings(65), (tc) => {
      const due = tc.draw(integers({ minValue: MINUTE + 1, maxValue: MAX_WAIT_MS }));
      const sleptAt = tc.draw(integers({ minValue: 0, maxValue: due - MINUTE - 1 }));
      const nextCheck = (Math.floor(sleptAt / MINUTE) + 1) * MINUTE;
      const jumpedBy = round(due) - sleptAt + duration(tc);
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])));
      assert.ok(fail(pi, "usage", due));
      pi.advanceTo(sleptAt, "scheduled");
      pi.jumpWallBy(jumpedBy);
      pi.advanceTo(nextCheck - 1, "scheduled");
      checkWait(pi, true, []);
      pi.advanceTo(nextCheck, "scheduled");
      checkWait(pi, false, [marker("usage", due, 1)]);
      assert.deepEqual(pi.sentTimes, [nextCheck + jumpedBy]);
    });
  });

  test("clock steps never cause a usage retry before the provider wall deadline", () => {
    assertHegel(propertySettings(65), (tc) => {
      const due = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS }));
      const correctAt = tc.draw(integers({ minValue: 0, maxValue: due - 1 }));
      const rollback = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS }));
      const steps = tc.draw(
        arrays(integers({ minValue: -2 * MINUTE, maxValue: 2 * MINUTE }), { maxSize: 6 }),
      );
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])));
      assert.ok(fail(pi, "usage", due));
      assert.deepEqual(pi.notifications[0], {
        level: "warning",
        message: `Usage limit reached. Retry planned for ${pi.deps.formatTime(round(due))}; \`/retry off\` cancels.`,
      });
      pi.advanceTo(correctAt, "scheduled");
      pi.jumpWallBy(-rollback);
      pi.advanceTo(due, "scheduled");
      assert.deepEqual(pi.sentTimes, [], "the original elapsed delay is not the reset");
      checkWait(pi, true, []);

      let elapsed = due;
      for (const step of steps) {
        pi.jumpWallBy(step);
        elapsed += duration(tc);
        pi.advanceTo(elapsed, "scheduled");
      }
      pi.advanceTo(elapsed + Math.max(0, round(due) - pi.deps.now()) + MINUTE, "scheduled");
      checkWait(pi, false, [marker("usage", due, 1)]);
      assert.ok(
        pi.sentTimes.every((at) => at >= due),
        "no submission before wall-clock reset",
      );
    });
  });

  test("a backwards wall jump cannot postpone an idle transient retry", () => {
    assertHegel(propertySettings(65), (tc) => {
      const eighths = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS / (MINUTE / 8) }));
      const due = eighths * (MINUTE / 8);
      const jumpAt = tc.draw(integers({ minValue: 0, maxValue: due - 1 }));
      const rollback = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS }));
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])), due / MINUTE, due / MINUTE);
      assert.ok(fail(pi, "transient", due));
      pi.advanceTo(jumpAt, "scheduled");
      pi.jumpWallBy(-rollback);
      pi.advanceTo(due - 1, "scheduled");
      checkWait(pi, true, []);
      pi.advanceTo(due, "scheduled");
      checkWait(pi, false, [marker("transient", due, 1)]);
    });
  });

  test("RT04 a corrected forward wall step does not shorten the transient window", () => {
    assertHegel(propertySettings(65), (tc) => {
      const eighths = tc.draw(integers({ minValue: 1, maxValue: 240 }));
      const spare = tc.draw(integers({ minValue: 0, maxValue: 7 }));
      const due = eighths * (MINUTE / 8);
      const jump = tc.draw(integers({ minValue: spare * (MINUTE / 8) + 1, maxValue: MINUTE }));
      const window = (2 * eighths + 8 + spare) / 8;
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])), window, eighths / 8);
      assert.ok(fail(pi, "transient", due));
      pi.advanceTo(due, "scheduled");
      const first = marker("transient", due, 1);
      checkWait(pi, false, [first]);
      pi.jumpWallBy(jump);
      assert.ok(fail(pi, "transient", 2 * due));
      pi.jumpWallBy(-jump);
      pi.setIdle(false);
      pi.advanceTo(2 * due, "scheduled");
      checkWait(pi, true, [first]);
      pi.setIdle(true);
      pi.advanceTo(2 * due + MINUTE, "scheduled");
      checkWait(pi, false, [first, marker("transient", 2 * due, 2)]);
      assert.deepEqual(pi.sentTimes, [due, 2 * due + MINUTE]);
    });
  });

  test("the next transient announcement uses the wall time after a clock correction", () => {
    assertHegel(propertySettings(65), (tc) => {
      const eighths = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS / (MINUTE / 8) }));
      const due = eighths * (MINUTE / 8);
      const correction = tc.draw(integers({ minValue: 1, maxValue: MAX_WAIT_MS }));
      const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
      for (const step of [-correction, correction]) {
        const window = (2 * due + MAX_WAIT_MS) / MINUTE;
        const pi = host(mode, window, eighths / 8);
        assert.ok(fail(pi, "transient", due));
        pi.advanceTo(due, "scheduled");
        checkWait(pi, false, [marker("transient", due, 1)]);
        pi.jumpWallBy(step);
        assert.ok(fail(pi, "transient", 2 * due));
        const announcedAt = pi.deps.now() + due;
        const time = pi.deps.formatTime(announcedAt);
        assert.deepEqual(pi.notifications.at(-1), {
          level: "warning",
          message: `Provider error. Retry planned for ${time} (attempt 2); \`/retry off\` cancels.`,
        });
        assert.equal(pi.widgetText(RETRY_TYPE)?.includes(`target ${time} ·`), true);
        pi.advanceTo(2 * due, "scheduled");
        assert.deepEqual(pi.sentTimes, [due, announcedAt]);
      }
    });
  });

  test("RT04 rolling the wall clock back cannot extend the window while Pi is busy", () => {
    assertHegel(propertySettings(65), (tc) => {
      const eighths = tc.draw(integers({ minValue: 1, maxValue: 240 }));
      const spare = tc.draw(integers({ minValue: 0, maxValue: 7 }));
      const rollback = tc.draw(integers({ minValue: MINUTE, maxValue: WINDOW_MS }));
      const due = eighths * (MINUTE / 8);
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])), (eighths + spare) / 8, eighths / 8);
      assert.ok(fail(pi, "transient", due));
      pi.setIdle(false);
      pi.advanceTo(due, "scheduled");
      checkWait(pi, true, []);
      pi.jumpWallBy(-rollback);
      pi.setIdle(true);
      pi.advanceTo(due + MINUTE, "scheduled");
      checkWait(pi, false, []);
      assert.deepEqual(pi.notifications.at(-1), {
        message: "Provider error persists after 0 automatic retries. Send a message to continue.",
        level: "warning",
      });
    });
  });

  test("RT04 a wall rollback between failures cannot fit a later retry into the original window", () => {
    assertHegel(propertySettings(65), (tc) => {
      const eighths = tc.draw(integers({ minValue: 1, maxValue: 240 }));
      const spare = tc.draw(integers({ minValue: 0, maxValue: eighths - 1 }));
      const due = eighths * (MINUTE / 8);
      const pi = host(tc.draw(sampledFrom(["tui", "rpc"])), (eighths + spare) / 8, eighths / 8);
      assert.ok(fail(pi, "transient", due));
      pi.advanceTo(due, "scheduled");
      const sent = [marker("transient", due, 1)];
      checkWait(pi, false, sent);
      pi.jumpWallBy(-due);
      assert.equal(fail(pi, "transient", 2 * due), undefined);
      checkWait(pi, false, sent);
      assert.deepEqual(pi.notifications.at(-1), {
        message: "Provider error persists after 1 automatic retries. Send a message to continue.",
        level: "warning",
      });
    });
  });

  test("RT06 submits each marker exactly once on the first due idle tick", async () => {
    await assertLifecycle();
  });

  test("a reset up to two minutes old waits a full minute before resuming", () => {
    const pi = host("rpc");
    pi.advanceTo(2 * MINUTE);
    assert.equal(fail(pi, "usage", -1), undefined);
    assert.ok(fail(pi, "usage", 0));
    pi.advanceTo(3 * MINUTE - 1, "scheduled");
    assert.deepEqual(pi.sentTimes, []);
    pi.advanceTo(3 * MINUTE, "scheduled");
    assert.deepEqual(pi.sentTimes, [3 * MINUTE]);
  });

  test("turning retry off clears an exhausted transient streak", async () => {
    const pi = host("tui", 1);
    assert.ok(fail(pi, "transient", MINUTE));
    pi.advanceTo(MINUTE);
    await pi.command("off");
    await pi.command("on");
    assert.ok(fail(pi, "transient", 2 * MINUTE));
    pi.advanceTo(2 * MINUTE);
    assert.deepEqual(pi.sent, [marker("transient", MINUTE, 1), marker("transient", 2 * MINUTE, 1)]);
  });

  test("RT08 abort at settlement cancels the wait and resets the transient streak", () => {
    const pi = waitBeforeSettlement();
    pi.agentSettled(true);
    checkWait(pi, false, []);
    pi.advanceTo(MINUTE);
    checkWait(pi, false, []);
    assert.ok(fail(pi, "transient", 2 * MINUTE), "abort resets the transient streak");
    checkWait(pi, true, []);
    pi.shutdown();
  });

  test("RT02 uses only the current eligible notice without falling back from an unusable valid notice", async () => {
    await assertNotice();
  });

  test("RT09 targets only the terminal assistant failure and filters only retry markers in order", async () => {
    for (const mode of ["tui", "rpc"] as const) {
      const empty = host(mode);
      empty.startRun();
      assert.equal(empty.settle("error", [metadata("state")]), undefined);
      checkWait(empty, false, []);

      const pi = host(mode);
      const text = "newer extension message";
      const extension = customMessage("other", text);
      pi.startRun();
      assert.equal(
        pi.settle("error", [
          assistantEntry("old", "error", CONNECTION_ERROR),
          {
            sourceEntry: {
              type: "custom_message",
              id: "extension",
              parentId: "old",
              timestamp: "",
              customType: "other",
              content: text,
              display: true,
            },
            messages: [extension],
          },
        ]),
        undefined,
      );
      checkWait(pi, false, []);
    }
    await assertContext();
  });
});
