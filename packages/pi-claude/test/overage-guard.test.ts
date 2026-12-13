import type { Types } from "effect";
import { describe, expect, test } from "vitest";
import type { BridgeEvent } from "../bridge";
import { SdkOverageError } from "../sdk/errors";
import { formatSdkRunError, writeSdkFailureDiagnostic } from "../sdk/failure-diagnostics";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet } from "./fixtures";

type RateLimitInfo = {
  readonly status: string;
  readonly resetsAt?: number;
  readonly isUsingOverage?: boolean;
  readonly rateLimitType?: string;
  readonly overageResetsAt?: number;
};

const RESET = 1_792_548_000;

function limit(info: RateLimitInfo) {
  return { type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" };
}

async function run(
  messages: ReadonlyArray<unknown>,
  allow: boolean,
  allowExtraUsage?: () => boolean,
) {
  let signal: AbortSignal | undefined;

  async function* query(params: Parameters<RunSdkQuery>[0]) {
    signal = params.options?.abortController?.signal;
    yield* messages;
  }

  const options: Types.Mutable<RunnerOptions> = {
    runSdkQuery: query,
    claudeExecutable: "/usr/bin/claude",
    sdkEnvironment: allow ? { PI_CLAUDE_ALLOW_EXTRA_USAGE: "1" } : {},
  };

  if (allowExtraUsage !== undefined) {
    options.allowExtraUsage = allowExtraUsage;
  }

  const events = await drain(createClaudeAgentSdkRunner(options)(requestFixture(), sonnet, {}));

  return { events, signal };
}

function lastFailure(events: ReadonlyArray<BridgeEvent>) {
  const last = events.at(-1);

  if (last?.type !== "failed") {
    throw new Error("test setup: expected a failed event");
  }

  return last.error;
}

function failureTags(events: ReadonlyArray<BridgeEvent>): Array<string> {
  return events.flatMap((event) => (event.type === "failed" ? [event.error._tag] : []));
}

describe("Extra Usage guard", () => {
  const overage = limit({ status: "allowed", isUsingOverage: true, overageResetsAt: RESET });

  test("fails the turn with a typed error and requests abort when not allowed", async () => {
    const { events, signal } = await run([overage, resultMessage({})], false);
    const error = lastFailure(events);
    expect(error).toBeInstanceOf(SdkOverageError);
    expect(error.message).toBe(
      `Plan limit hit until ${new Date(RESET * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC; stopped to avoid Extra Usage. To allow it, run \`/claude extra-usage on\`.`,
    );
    const lines: Array<string> = [];
    writeSdkFailureDiagnostic(error, (line) => {
      lines.push(line);
    });
    expect(lines).toStrictEqual([
      '[claude-error] {"schemaVersion":1,"kind":"usage-limit","errorTag":"SdkOverageError"}\n',
    ]);
    expect(formatSdkRunError(error)).toContain("Extra Usage");
    expect(signal?.aborted).toBe(true);
  });

  test("lets the turn finish when opted in", async () => {
    const { events } = await run([overage, resultMessage({})], true);
    expect(failureTags(events)).not.toContain("SdkOverageError");
  });

  test.each([
    [true, false, "SdkOverageError"],
    [false, true, undefined],
  ])(
    "a live switch overrides the environment (environment %s, switch %s)",
    async (environment, live, tag) => {
      const { events } = await run([overage, resultMessage({})], environment, () => live);
      expect(failureTags(events).at(0)).toBe(tag);
    },
  );

  test("reads the live switch when Extra Usage is reported, not when the turn starts", async () => {
    let allowed = false;

    async function* query() {
      yield { type: "system", subtype: "init", claude_code_version: "2.1.317" };
      allowed = true;
      yield overage;
      yield resultMessage({});
    }

    const events = await drain(
      createClaudeAgentSdkRunner({
        runSdkQuery: query,
        claudeExecutable: "/usr/bin/claude",
        sdkEnvironment: {},
        allowExtraUsage: () => allowed,
      })(requestFixture(), sonnet, {}),
    );

    expect(failureTags(events)).toStrictEqual([]);
  });

  test.each([
    [
      "rejected overage window (nothing billed)",
      { status: "rejected", rateLimitType: "overage", resetsAt: RESET },
    ],
  ])("%s is not an Extra Usage failure", async (_name, info) => {
    const { events } = await run([limit(info), resultMessage({})], false);
    expect(failureTags(events)).not.toContain("SdkOverageError");
  });
});
