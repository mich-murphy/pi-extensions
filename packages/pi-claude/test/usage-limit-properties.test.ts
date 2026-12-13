import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { BridgeEvent } from "../bridge";
import { writeSdkFailureDiagnostic } from "../sdk/failure-diagnostics";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { UsageLimitObservation } from "../sdk/runner";
import { requestFixture, resultMessage, sonnet } from "./fixtures";

const changes = [
  "replace",
  "missing",
  "invalid",
  "allowed",
  "warning",
  "unknown",
  "malformed",
] as const;

function window(status: string, resetsAt?: unknown) {
  return { type: "rate_limit_event", rate_limit_info: { status, resetsAt } };
}

function update(kind: (typeof changes)[number], seconds: number, invalid: unknown) {
  const rows = {
    replace: { raw: window("rejected", seconds), rejected: true, reset: seconds },
    missing: { raw: window("rejected"), rejected: true, reset: undefined },
    invalid: { raw: window("rejected", invalid), rejected: true, reset: undefined },
    allowed: { raw: window("allowed", seconds), rejected: false, reset: undefined },
    warning: { raw: window("allowed_warning", seconds), rejected: false, reset: undefined },
    unknown: { raw: window("future_status", seconds), rejected: false, reset: undefined },
    malformed: {
      raw: { type: "rate_limit_event", rate_limit_info: "bad" },
      rejected: false,
      reset: undefined,
    },
  };
  return rows[kind];
}

const failures = ["explicit", "rate", "billing", "auth", "unrelated", "success"] as const;
const observers = ["normal", "throw", "reject"] as const;

function framesFor(failure: (typeof failures)[number]) {
  const { error, result } = {
    explicit: {
      error: "unknown",
      result: resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
    },
    rate: { error: "rate_limit", result: resultMessage({ is_error: true }) },
    billing: { error: "billing_error", result: resultMessage({ is_error: true }) },
    auth: {
      error: "authentication_failed",
      result: resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
    },
    unrelated: { error: "server_error", result: resultMessage({ is_error: true }) },
    success: { error: undefined, result: resultMessage() },
  }[failure];
  return error === undefined
    ? [result]
    : [{ type: "assistant", message: { usage: {} }, error }, result];
}

function drawTurn(tc: TestCase) {
  const first = tc.draw(
    integers({ minValue: 1, maxValue: 2_500_000_000 }),
    "first reset in seconds",
  );
  const kinds = tc.draw(arrays(sampledFrom(changes), { maxSize: 5 }), "later rate updates");
  const invalid = tc.draw(
    sampledFrom([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 8_640_000_000_001, "1800000000"]),
    "invalid reset",
  );
  const failure = tc.draw(sampledFrom(failures), "terminal category");
  const observer = tc.draw(sampledFrom(observers), "notice observer behavior");
  const updates = ["replace" as const, ...kinds].map((kind, index) =>
    update(kind, first + index, invalid),
  );
  const frames = [...updates.map(({ raw }) => raw), ...framesFor(failure)];
  return { kinds, updates, frames, failure, observer };
}

type Turn = ReturnType<typeof drawTurn>;

type Entry = UsageLimitObservation | string;

const decodeDiagnostic = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ kind: Schema.String })),
);

function terminal(event: BridgeEvent) {
  if (event.type === "failed") {
    let line = "";
    writeSdkFailureDiagnostic(event.error, (written) => {
      line = written;
    });
    return decodeDiagnostic(line.slice("[claude-error] ".length)).kind;
  }
  return event.type === "done" ? "done" : undefined;
}

async function observe({ frames, observer }: Turn) {
  const observed: Array<Entry> = [];
  let activeFrames = frames;
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    async *runSdkQuery() {
      yield* activeFrames;
    },
    usageLimitObserver: (limit): Promise<never> | undefined => {
      observed.push(limit);
      if (observer === "throw") {
        throw new Error("offline synchronous observer");
      }
      if (observer === "reject") {
        return Promise.reject(new Error("offline asynchronous observer"));
      }
      return undefined;
    },
  });
  async function collect() {
    observed.length = 0;
    for await (const event of run(requestFixture(), sonnet)) {
      const kind = terminal(event);
      if (kind !== undefined) {
        observed.push(kind);
      }
    }
    return [...observed];
  }
  const first = await collect();
  activeFrames = framesFor("rate");
  return { first, next: await collect() };
}

function expectedOutcome({ updates, failure }: Turn) {
  const latest = updates.at(-1);
  const kind = {
    explicit: "usage-limit",
    rate: latest?.rejected === true ? "usage-limit" : "rate-limit",
    billing: "usage-limit",
    auth: "authentication",
    unrelated: "server-error",
    success: "done",
  }[failure];
  const reset = latest?.reset;
  const notice = kind === "usage-limit" && reset !== undefined ? [{ resetsAt: reset * 1000 }] : [];
  return { notice, kind };
}

const reach = [
  ...changes,
  ...failures,
  "explicit with notice",
  "rate with notice",
  "auth with reset",
  "billing with reset",
  "billing without reset",
  "throw with notice",
  "reject with notice",
] as const;

function markNotice(turn: Turn, emits: boolean, hit: Hit<(typeof reach)[number]>) {
  hit(turn.failure);
  const last = turn.kinds.at(-1);
  if (last !== undefined) {
    hit(last);
  }
  if (turn.failure === "billing") {
    hit(emits ? "billing with reset" : "billing without reset");
  }
  if (emits && turn.observer !== "normal") {
    hit(`${turn.observer} with notice`);
  }
}

function markPrecedence(turn: Turn, emits: boolean, hit: Hit<(typeof reach)[number]>) {
  if (emits && (turn.failure === "explicit" || turn.failure === "rate")) {
    hit(`${turn.failure} with notice`);
  }
  if (turn.failure === "auth" && turn.updates.at(-1)?.reset !== undefined) {
    hit("auth with reset");
  }
}

async function assertNotice(tc: TestCase, hit: Hit<(typeof reach)[number]>) {
  const turn = drawTurn(tc);
  const { notice, kind } = expectedOutcome(turn);
  const observed = await observe(turn);
  tc.note(`expected notification sequence: ${JSON.stringify([...notice, kind])}`);
  expect(observed.first).toStrictEqual([...notice, kind]);
  expect(observed.next).toStrictEqual(["rate-limit"]);
  markNotice(turn, notice.length > 0, hit);
  markPrecedence(turn, notice.length > 0, hit);
}

describe("Claude usage-limit notice properties", () => {
  test(
    "uses only the latest query's rejected reset and publishes it before failure",
    { timeout: propertyTimeout(5000, 125) },
    async () => {
      await reachRun(propertySettings(125), reach, assertNotice);
    },
  );
});
