import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, composite, sampledFrom } from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { BridgeEvent } from "../bridge";
import type { CacheDiagnostic } from "../cache-tracker";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import { blockedUntil, ClaudeUsageQueries } from "../sdk-usage";
import type { UsageLookup } from "../sdk-usage";
import { createPlanLimitedRunner } from "../sdk/plan-limits";
import type { RunSdkQuery, UsageLimitObservation } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  streamEvent,
  transcriptFixture,
  sonnet,
} from "./fixtures";
import { expectResultFailure, failureOf, queryWith, runTurn } from "./runner-fixture";

const INVALID_CALL = { name: "pi_call", arguments: {} };

async function diagnose(...messages: ReadonlyArray<unknown>): Promise<Array<CacheDiagnostic>> {
  return diagnoseQuery(queryWith([], ...messages));
}

async function diagnoseQuery(runSdkQuery: RunSdkQuery): Promise<Array<CacheDiagnostic>> {
  const diagnostics: Array<CacheDiagnostic> = [];
  await runTurn(runSdkQuery, requestFixture({ cacheBreakpoints: [0] }), {
    cacheDiagnostics: Effect.runSync(
      createCacheDiagnosticTracker((diagnostic) => {
        diagnostics.push(diagnostic);
      }),
    ),
  });

  return diagnostics;
}

async function observeUsageLimits(...messages: ReadonlyArray<unknown>) {
  const observations: Array<UsageLimitObservation> = [];

  const events = await runTurn(queryWith([], ...messages), requestFixture(), {
    usageLimitObserver: (observation) => {
      observations.push(observation);
    },
  });

  return { events, observations };
}

function rateLimitEvent(info: {
  readonly status: string;
  readonly resetsAt?: number;
  readonly rateLimitType?: string;
}) {
  return { type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" };
}

const usageLimitResult = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });

function throwUsageObserver(): void {
  throw new Error("private observer failure");
}

async function rejectUsageObserver(): Promise<void> {
  throw new Error("private observer rejection");
}

describe("usage limit observation", () => {
  test.each([
    ["throws", throwUsageObserver],
    ["rejects", rejectUsageObserver],
  ] as const)(
    "isolates an observer that %s and still closes the query",
    async (_name, usageLimitObserver) => {
      let closed = false;
      let signal: AbortSignal | undefined;

      const events = await runTurn(
        (params) => {
          signal = params.options?.abortController?.signal;

          return (async function* () {
            try {
              yield rateLimitEvent({ status: "rejected", resetsAt: 1_792_548_000 });
              yield usageLimitResult;
              throw new Error("must not read after result");
            } finally {
              closed = true;
            }
          })();
        },
        requestFixture(),
        { usageLimitObserver },
      );

      expectResultFailure(failureOf(events), { category: "usage-limit" });
      expect(events.filter((event) => event.type === "failed")).toHaveLength(1);
      expect(closed).toBe(true);
      expect(signal?.aborted).toBe(true);
    },
  );

  test.each([["a malformed event", [{ type: "rate_limit_event", rate_limit_info: "full" }]]])(
    "reports nothing for %s",
    async (_name, preamble) => {
      const { events, observations } = await observeUsageLimits(...preamble, usageLimitResult);

      expect(failureOf(events)).toMatchObject({ category: "usage-limit" });
      expect(observations).toStrictEqual([]);
    },
  );

  test.each([
    ["rapid-refill terminal", "rapid_refill_breaker", "unknown", true],
    ["billing API error", undefined, "billing_error", true],

    ["cancellation over earlier rate limit", "aborted_streaming", "rate_limit", false],

    ["unclassified terminal", undefined, "unknown", false],
  ])("uses effective error classification: %s", async (_name, terminalReason, apiError, notify) => {
    const { observations } = await observeUsageLimits(
      rateLimitEvent({ status: "rejected", resetsAt: 1_792_548_000 }),
      { type: "assistant", message: { usage: {} }, error: apiError },
      resultMessage({ is_error: true, terminal_reason: terminalReason }),
    );

    expect(observations).toHaveLength(Number(notify));
    expect(observations.every(({ resetsAt }) => resetsAt === 1_792_548_000_000)).toBe(true);
  });
});

const guardEvent = {
  type: "rate_limit_event",
  rate_limit_info: { status: "allowed", isUsingOverage: true, overageResetsAt: 2_000_000_000 },
};

const RESET = Date.UTC(2099, 0);

const never = async (): Promise<never> => Promise.withResolvers<never>().promise;

const failures = {
  start: () => {
    throw new Error("offline start failure");
  },
  read: async () => {
    throw new Error("offline read failure");
  },
  timeout: never,
  parse: async () => "unrecognized",
  unavailable: async () => ({
    subscription_type: null,
    rate_limits_available: false,
    rate_limits: null,
  }),
};

function failedLookup(failure: keyof typeof failures): ReturnType<UsageLookup> {
  const layer = ClaudeUsageQueries.fromStart(() => ({
    readUsage: failure === "start" ? failures.start() : failures[failure],
    close: async () => undefined,
  }));
  return blockedUntil(sonnet.id).pipe(Effect.provide(layer));
}

function usageRunner(usageLookup: UsageLookup) {
  const observations: Array<UsageLimitObservation> = [];
  let extraUsage = false;
  const query = vi.fn<RunSdkQuery>();
  const run = createPlanLimitedRunner({
    allowExtraUsage: () => extraUsage,
    claudeExecutable: "/offline/claude",
    runSdkQuery: query,
    usageLookup: (modelId) => Effect.suspend(() => usageLookup(modelId)),
    usageLimitObserver: (notice) => {
      observations.push(notice);
    },
  });
  const turn = async (signal?: AbortSignal, model = sonnet) =>
    drain(run(requestFixture(), model, signal === undefined ? undefined : { signal }));
  const nextQuery = (...frames: ReadonlyArray<unknown>) => {
    query.mockImplementation(async function* () {
      yield* frames;
    });
  };
  return {
    turn,
    nextQuery,
    query,
    observations,
    allowExtraUsage: (allowed: boolean) => {
      extraUsage = allowed;
    },
  };
}

async function seedStop(pi: ReturnType<typeof usageRunner>) {
  pi.nextQuery(guardEvent);
  expect(failureOf(await pi.turn())._tag).toBe("SdkOverageError");
  pi.query.mockClear();
  pi.observations.length = 0;
  pi.nextQuery(resultMessage());
}

function assertAssistant(message: Message | undefined): asserts message is AssistantMessage {
  if (message?.role !== "assistant") {
    throw new Error("expected assistant fixture");
  }
}

const EVENT_RESET_SECONDS = 1_900_000_000;

const resetOffsets = { blocked: 3_600_000, "just expired": -120_000, stale: -120_001 };

const lookupMeanings = {
  blocked: "refuse",
  "just expired": "refuse",
  stale: "send",
  available: "send",
  read: "send",
  start: "stop",
  parse: "stop",
  unavailable: "stop",
} as const;

type LookupKind = keyof typeof lookupMeanings;

const lookupKinds = [
  "blocked",
  "just expired",
  "stale",
  "available",
  "read",
  "start",
  "parse",
  "unavailable",
] as const satisfies ReadonlyArray<LookupKind>;

const replies = {
  done: [resultMessage()],
  overage: [guardEvent, resultMessage()],
  "rejected with reset": [
    rateLimitEvent({ status: "rejected", resetsAt: EVENT_RESET_SECONDS }),
    usageLimitResult,
  ],
  "rejected without reset": [usageLimitResult],
};

function lookupAnswer(kind: LookupKind): ReturnType<UsageLookup> {
  if (kind === "blocked" || kind === "just expired" || kind === "stale") {
    return Effect.sync(() => Date.now() + resetOffsets[kind]);
  }

  return kind === "available" ? Effect.succeed(0) : failedLookup(kind);
}

const opus = { ...sonnet, id: "claude-5.5-opus" };

function drawPlanTurn(tc: TestCase) {
  return {
    model: tc.draw(sampledFrom([sonnet, sonnet, opus]), "model"),
    extraUsage: tc.draw(sampledFrom([false, false, true]), "Extra Usage on"),
    first: tc.draw(sampledFrom(lookupKinds), "pre-turn lookup"),
    second: tc.draw(sampledFrom(lookupKinds), "pre-turn lookup after 60 s"),
    cancel: tc.draw(booleans(), "cancel during the 60 s pause"),
    reply: tc.draw(
      sampledFrom(["done", "overage", "rejected with reset", "rejected without reset"] as const),
      "Claude reply",
    ),
    after: tc.draw(sampledFrom(lookupKinds), "lookup after a limit stop"),
  };
}

type PlanTurn = ReturnType<typeof drawPlanTurn>;

const planTurnReach = [
  "refused",
  "stopped on a permanent failure",
  "cancelled",
  "sent after a clear check",
  "sent after two temporary failures",
  "sent on Extra Usage after a stop",
  "sent without a check",
] as const;

function checkedKind(stopped: boolean, turn: PlanTurn): LookupKind | "none" {
  if (!stopped || turn.extraUsage) {
    return "none";
  }

  return turn.first === "read" ? turn.second : turn.first;
}

function pausesBeforeSending(stopped: boolean, turn: PlanTurn): boolean {
  return checkedKind(stopped, turn) !== "none" && turn.first === "read";
}

function replyOutcome({ reply, extraUsage }: PlanTurn) {
  if (reply === "overage") {
    return extraUsage ? "done" : "SdkOverageError";
  }

  return reply === "done" ? "done" : "usage-limit";
}

function publishedReset(kind: LookupKind, reply: PlanTurn["reply"], now: number): Array<number> {
  if (kind === "blocked" || kind === "just expired" || kind === "stale") {
    return [now + resetOffsets[kind]];
  }

  return reply === "rejected with reset" ? [EVENT_RESET_SECONDS * 1000] : [];
}

function sentReach(stopped: boolean, turn: PlanTurn): (typeof planTurnReach)[number] {
  if (!stopped) {
    return "sent without a check";
  }

  if (turn.extraUsage) {
    return "sent on Extra Usage after a stop";
  }

  return turn.first === "read" && turn.second === "read"
    ? "sent after two temporary failures"
    : "sent after a clear check";
}

function expectedSend(stopped: boolean, turn: PlanTurn, checks: number, now: number) {
  const outcome = replyOutcome(turn);
  const limited = outcome !== "done";
  return {
    queries: 1,
    published: limited ? publishedReset(turn.after, turn.reply, now) : [],
    outcome,
    lookups: checks + Number(limited),
    stopped: limited || (stopped && turn.extraUsage),
    reach: sentReach(stopped, turn),
  } as const;
}

function expectedTurn(stopped: boolean, turn: PlanTurn, now: number) {
  const kind = checkedKind(stopped, turn);
  const paused = pausesBeforeSending(stopped, turn);
  const checks = Number(kind !== "none") + Number(paused);
  const unsent = { queries: 0, published: [] };

  if (paused && turn.cancel) {
    return {
      ...unsent,
      outcome: "Cancelled",
      lookups: 1,
      stopped: true,
      reach: "cancelled",
    } as const;
  }

  const meaning = kind === "none" ? "send" : lookupMeanings[kind];

  if (meaning === "refuse" && kind !== "none") {
    const published = publishedReset(kind, "done", now);
    return {
      ...unsent,
      published,
      outcome: "usage-limit",
      lookups: checks,
      stopped: true,
      reach: "refused",
    } as const;
  }

  if (meaning === "stop") {
    const reach = "stopped on a permanent failure";
    return { ...unsent, outcome: "provider", lookups: checks, stopped: false, reach } as const;
  }

  return expectedSend(stopped, turn, checks, now);
}

function modelsToCheck(
  before: ReadonlySet<string>,
  { model }: PlanTurn,
  {
    queries,
    outcome,
    stopped,
  }: Pick<ReturnType<typeof expectedTurn>, "queries" | "outcome" | "stopped">,
): ReadonlySet<string> {
  if (queries === 1 && outcome !== "done") {
    return new Set([sonnet.id, opus.id]);
  }

  const others = [...before].filter((id) => id !== model.id);
  return new Set(stopped ? [...others, model.id] : others);
}

function turnOutcome(events: ReadonlyArray<BridgeEvent>): string {
  if (events.length === 1 && events[0]?.type === "done") {
    return "done";
  }

  const error = failureOf(events);

  if (error._tag === "SdkResultError") {
    return error.category;
  }

  return error._tag === "SdkQueryError" ? error.reason._tag : error._tag;
}

function planSession() {
  let current: PlanTurn | undefined;
  let lookups = 0;
  const pi = usageRunner(() => {
    lookups++;
    if (current === undefined) {
      throw new Error("test setup: lookup outside a turn");
    }
    if (pi.query.mock.calls.length > 0) {
      return lookupAnswer(current.after);
    }
    return lookupAnswer(lookups === 1 ? current.first : current.second);
  });

  return async (turn: PlanTurn, pauses: boolean) => {
    current = turn;
    lookups = 0;
    pi.query.mockClear();
    pi.observations.length = 0;
    pi.allowExtraUsage(turn.extraUsage);
    pi.nextQuery(...replies[turn.reply]);
    const abort = new AbortController();
    const running = pi.turn(abort.signal, turn.model);
    let sentDuringPause = 0;

    if (pauses) {
      await vi.advanceTimersByTimeAsync(59_999);
      sentDuringPause = pi.query.mock.calls.length;
      if (turn.cancel) {
        abort.abort();
      }
      await vi.advanceTimersByTimeAsync(1);
    }

    const events = await running;
    expect(sentDuringPause).toBe(0);
    return {
      outcome: turnOutcome(events),
      queries: pi.query.mock.calls.length,
      published: pi.observations.map(({ resetsAt }) => resetsAt),
      lookups,
    };
  };
}

describe("limit-stop usage lookup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ["a failed lookup", failedLookup("read")],
    ["an unavailable plan", failedLookup("unavailable")],
    ["no blocking window", Effect.succeed(0)],
  ] as const)(
    "after %s, uses only a rejected event's plan reset or publishes nothing",
    async (_reason, outcome) => {
      const lookup = vi.fn<UsageLookup>(() => outcome);
      const pi = usageRunner(lookup);
      pi.nextQuery(
        {
          ...guardEvent,
          rate_limit_info: { status: "rejected", resetsAt: 1000, overageResetsAt: 2000 },
        },
        usageLimitResult,
      );
      expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
      expect(pi.observations).toStrictEqual([{ resetsAt: 1_000_000 }]);
      pi.allowExtraUsage(true);
      pi.nextQuery(usageLimitResult);
      expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
      expect(pi.observations).toHaveLength(1);
      const guard = usageRunner(lookup);
      guard.nextQuery(guardEvent);
      expect(failureOf(await guard.turn())).toMatchObject({
        _tag: "SdkOverageError",
        resetsAt: undefined,
      });
      expect(guard.observations).toStrictEqual([]);
      expect(lookup.mock.calls).toStrictEqual([[sonnet.id], [sonnet.id], [sonnet.id]]);
    },
  );

  test("aborts a pending limit-stop lookup when the caller cancels", async () => {
    const began = Promise.withResolvers<undefined>();
    const lookup = vi.fn<UsageLookup>(() =>
      Effect.sync(() => {
        began.resolve(undefined);
      }).pipe(Effect.andThen(Effect.never)),
    );
    const pi = usageRunner(lookup);
    const controller = new AbortController();
    pi.nextQuery(guardEvent);
    const result = pi.turn(controller.signal);
    await expect(
      Promise.race([began.promise.then(() => "lookup"), result.then(() => "failed")]),
    ).resolves.toBe("lookup");
    controller.abort();
    expect(failureOf(await result)._tag).toBe("SdkOverageError");
    expect(pi.observations).toStrictEqual([]);
  });

  test("a blocked pre-turn lookup publishes and fails without querying until available", async () => {
    const lookup = vi
      .fn<UsageLookup>()
      .mockReturnValueOnce(Effect.succeed(RESET))
      .mockReturnValueOnce(Effect.succeed(RESET + 1000))
      .mockReturnValue(Effect.succeed(0));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
    expect(pi.query).not.toHaveBeenCalled();
    expect(pi.observations).toStrictEqual([{ resetsAt: RESET + 1000 }]);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    expect(pi.query).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  test("a just-expired but still blocked window does not query", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 20, 12) });
    const resetsAt = Date.now() - 30_000;
    const lookup = vi.fn<UsageLookup>(() => Effect.succeed(resetsAt));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    const events = await pi.turn();
    expect(pi.query).not.toHaveBeenCalled();
    expectResultFailure(failureOf(events), { category: "usage-limit" });
    expect(pi.observations).toStrictEqual([{ resetsAt }]);
  });

  test("a blocked window older than two minutes is stale and clears the stop", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 20, 12) });
    const lookup = vi.fn<UsageLookup>(() => Effect.succeed(Date.now() - 3 * 60_000));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    expect(pi.query).toHaveBeenCalledTimes(2);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(pi.observations).toStrictEqual([]);
  });

  test("a permanent failure after a temporary failure stops the turn", async () => {
    vi.useFakeTimers();
    const lookup = vi
      .fn<UsageLookup>()
      .mockReturnValueOnce(Effect.succeed(RESET))
      .mockReturnValueOnce(failedLookup("read"))
      .mockReturnValueOnce(failedLookup("parse"));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    const turn = pi.turn();
    await vi.advanceTimersByTimeAsync(60_000);
    const events = await turn;
    expect(pi.query).not.toHaveBeenCalled();
    expect(failureOf(events).message).toMatch(/format.*recognize/iu);
    expect(pi.observations).toStrictEqual([]);
  });

  test.each([
    ["read", 0],
    ["timeout", 10_000],
  ] as const)(
    "a %s failure pauses for 60 s, then tries once before querying",
    async (reason, takes) => {
      vi.useFakeTimers();
      const lookup = vi
        .fn<UsageLookup>(() => failedLookup(reason))
        .mockReturnValueOnce(Effect.succeed(RESET));
      const pi = usageRunner(lookup);
      await seedStop(pi);
      expect(lookup).toHaveBeenCalledTimes(1);
      const turn = pi.turn();
      await vi.advanceTimersByTimeAsync(60_000 + 2 * takes - 1);
      expect(pi.query).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(turn).resolves.toMatchObject([{ type: "done" }]);
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(pi.query).toHaveBeenCalledTimes(1);
      expect(pi.observations).toStrictEqual([]);
    },
  );

  test("cancels a pre-turn delay without retrying the lookup or querying", async () => {
    vi.useFakeTimers();
    const lookup = vi.fn<UsageLookup>(() => failedLookup("read"));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    const abort = new AbortController();
    const turn = pi.turn(abort.signal);
    await vi.advanceTimersByTimeAsync(1);
    expect(lookup).toHaveBeenCalledTimes(2);
    abort.abort();
    expect(failureOf(await turn)).toMatchObject({
      _tag: "SdkQueryError",
      reason: { _tag: "Cancelled" },
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(pi.query).not.toHaveBeenCalled();
  });

  test.each([
    ["start", /could not start/iu],
    ["parse", /format.*recognize/iu],
    ["unavailable", /unavailable/iu],
  ] as const)("a permanent %s failure stops once, with no publish", async (failure, reason) => {
    const lookup = vi.fn<UsageLookup>(() => failedLookup(failure));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    const { message } = failureOf(await pi.turn());
    expect(message).toMatch(reason);
    const [assistant] = transcriptFixture([
      { role: "assistant", content: [], stopReason: "error", errorMessage: message },
    ]).messages;
    assertAssistant(assistant);
    expect(isRetryableAssistantError(assistant)).toBe(false);
    expect(pi.query).not.toHaveBeenCalled();
    expect(pi.observations).toStrictEqual([]);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  test("a clear check for one model does not clear another model's block", async () => {
    const pi = usageRunner((modelId) => Effect.succeed(RESET * Number(modelId === sonnet.id)));
    await seedStop(pi);
    await expect(pi.turn(undefined, opus)).resolves.toMatchObject([{ type: "done" }]);
    expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
    expect(pi.query).toHaveBeenCalledTimes(1);
  });

  test("a turn on Extra Usage does not clear a known block", async () => {
    const pi = usageRunner(() => Effect.succeed(RESET));
    await seedStop(pi);
    pi.allowExtraUsage(true);
    await expect(pi.turn()).resolves.toMatchObject([{ type: "done" }]);
    pi.allowExtraUsage(false);
    expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
    expect(pi.query).toHaveBeenCalledTimes(1);
  });

  test("a clear check older than a new stop is checked again before sending", async () => {
    const older = Promise.withResolvers<number>();
    const lookup = vi
      .fn<UsageLookup>(() => Effect.succeed(RESET))
      .mockReturnValueOnce(Effect.succeed(RESET))
      .mockReturnValueOnce(Effect.promise(async () => older.promise))
      .mockReturnValueOnce(Effect.succeed(0));
    const pi = usageRunner(lookup);
    await seedStop(pi);
    const waiting = pi.turn();
    pi.nextQuery(guardEvent);
    expect(failureOf(await pi.turn())._tag).toBe("SdkOverageError");
    older.resolve(0);
    expectResultFailure(failureOf(await waiting), { category: "usage-limit" });
    expect(pi.query).toHaveBeenCalledTimes(1);
  });

  test("a turn started while a stopped query is still closing is checked", async () => {
    const closing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const pi = usageRunner(() => Effect.succeed(RESET));
    pi.query.mockImplementationOnce(async function* () {
      try {
        yield guardEvent;
      } finally {
        closing.resolve(undefined);
        await release.promise;
      }
    });
    pi.query.mockImplementation(async function* () {
      yield resultMessage();
    });
    const stopped = pi.turn();
    await closing.promise;
    const next = await pi.turn();
    release.resolve(undefined);
    expect(failureOf(await stopped)._tag).toBe("SdkOverageError");
    expectResultFailure(failureOf(next), { category: "usage-limit" });
    expect(pi.query).toHaveBeenCalledTimes(1);
  });

  test("never publishes the reset of a rejected Extra Usage window", async () => {
    const pi = usageRunner(() => Effect.succeed(0));
    pi.nextQuery(
      rateLimitEvent({ status: "rejected", rateLimitType: "overage", resetsAt: 2_000_000_000 }),
      usageLimitResult,
    );
    expectResultFailure(failureOf(await pi.turn()), { category: "usage-limit" });
    expect(pi.observations).toStrictEqual([]);
  });

  test("a guard stop falls back to the plan reset rejected earlier in the turn", async () => {
    const pi = usageRunner(() => Effect.succeed(0));
    pi.nextQuery(rateLimitEvent({ status: "rejected", resetsAt: 1_900_000_000 }), guardEvent);
    expect(failureOf(await pi.turn())).toMatchObject({
      _tag: "SdkOverageError",
      resetsAt: 1_900_000_000_000,
    });
    expect(pi.observations).toStrictEqual([{ resetsAt: 1_900_000_000_000 }]);
  });

  test(
    "never sends a request while the plan is known to be blocked, over any sequence of turns",
    { timeout: propertyTimeout(5000) },
    async () => {
      await reachRun(propertySettings(), planTurnReach, async (tc, hit) => {
        const turns = tc.draw(arrays(composite(drawPlanTurn), { minSize: 1, maxSize: 8 }), "turns");
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 20, 12) });

        try {
          const play = planSession();
          let toCheck: ReadonlySet<string> = new Set();

          for (const turn of turns) {
            const stopped = toCheck.has(turn.model.id);
            const actual = await play(turn, pausesBeforeSending(stopped, turn));
            const prediction = expectedTurn(stopped, turn, Date.now());
            const { reach, stopped: _stopped, ...expected } = prediction;
            expect(actual).toStrictEqual(expected);
            hit(reach);
            toCheck = modelsToCheck(toCheck, turn, prediction);
          }
        } finally {
          vi.useRealTimers();
        }
      });
    },
  );
});

describe("cache diagnostics", () => {
  const usage = streamEvent({
    type: "message_delta",
    usage: { input_tokens: 5, output_tokens: 2, cache_read_input_tokens: 95 },
  });

  test("records the request and the final usage of a completed turn", async () => {
    await expect(diagnose(usage, resultMessage())).resolves.toMatchObject([
      { type: "request", turn: 1, model: "claude/claude-5.5-sonnet", breakpoints: [0] },
      { type: "usage", turn: 1, input: 5, cacheRead: 95, cacheReadPercent: 95 },
    ]);
  });

  test("records internal round-trips, side-model totals and error results without any payloads", async () => {
    const diagnostics = await diagnoseQuery(async function* fakeQuery(params) {
      const hook = installedHook(params);
      await deliverToolUse(hook, { id: "private denied id", input: INVALID_CALL });
      await deliverToolUse(hook, {
        id: "private top id",
        toolName: "private tool",
        input: { secret: true },
      });
      yield streamEvent({
        type: "content_block_start",
        content_block: { type: "tool_use", name: "private tool" },
      });
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 5 },
          content: [
            { type: "tool_use", name: "private name", input: { secret: true } },
            { type: "tool_use", name: "private name2", input: {} },
          ],
        },
        error: "rate_limit",
      };
      yield {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              is_error: true,
              content: "private error",
              tool_use_id: "private id",
            },
            { type: "tool_result", is_error: false, content: "private success" },
          ],
        },
        tool_use_result: { private: "output" },
      };
      yield {
        type: "assistant",
        message: {
          usage: { input_tokens: 8 },
          content: [{ type: "tool_use", input: { private: true } }],
        },
        error: "authentication_failed",
      };
      yield resultMessage({
        num_turns: 3,
        usage: { input_tokens: 20, cache_read_input_tokens: 100 },
        modelUsage: {
          sonnet: { inputTokens: 20, cacheReadInputTokens: 100, cacheCreationInputTokens: 0 },
          "private custom routing": {
            inputTokens: 7,
            cacheReadInputTokens: 8,
            cacheCreationInputTokens: 9,
          },
        },
      });
    });

    expect(diagnostics.at(-1)).toMatchObject({
      type: "usage",
      input: 20,
      cacheRead: 100,
      promptTokens: 120,
      query: {
        outcome: "failed",
        numTurns: 3,
        models: [
          { model: "sonnet", promptTokens: 120 },
          { model: "unknown-2", promptTokens: 24 },
        ],
        apiError: "authentication_failed",
        assistantToolUses: 3,
        maxAssistantToolUses: 2,
        errorToolResults: 1,
        invalidGatewayCalls: 0,
        unexpectedToolCalls: 2,
        fallbackCalls: 0,
      },
    });
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });

  test("records safe diagnostics when the query ends without a result or usage", async () => {
    const diagnostics = await diagnoseQuery(async function* () {
      yield { type: "system", private: "ignored" };
    });
    expect(diagnostics).toMatchObject([
      { type: "request" },
      { type: "query", query: { outcome: "failed" } },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("private");
  });
});
