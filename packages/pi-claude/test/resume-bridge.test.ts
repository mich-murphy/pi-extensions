import type {
  AgentSession,
  ExtensionFactory,
  ProviderConfig,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import { registerClaudeResume } from "../resume";
import type { ClaudeResume } from "../resume";
import type { UsageLookup } from "../sdk-usage";
import { createPlanLimitedRunner } from "../sdk/plan-limits";
import { resultMessage, textDelta } from "./fixtures";
import { withStderr } from "./support/diagnostics";
import { fakePi } from "./support/resume-host";
import { scriptedQuery } from "./support/sdk";
import type { SdkScript } from "./support/sdk";
import { withOfflineSession } from "./support/session";
import { withWorkspace } from "./support/workspace";

const wall = Date.parse("2026-12-20T12:00:00Z");
const delay = 60_000;
const reset = wall + delay;
const input = "Retain the original task";
const failedText = "FAILED_ATTEMPT_SENTINEL";

function rig(steps: SdkScript["steps"]) {
  const clock = fakePi();
  clock.jumpWallBy(wall);
  let resume: ClaudeResume | undefined;
  const extension: ExtensionFactory = (pi) => {
    resume = registerClaudeResume(pi, clock.deps);
  };
  const sdk = scriptedQuery(
    { steps },
    { steps: [() => textDelta("Continued"), () => resultMessage()] },
  );
  const lookup = vi
    .fn<UsageLookup>(() => Effect.succeed(0))
    .mockReturnValueOnce(Effect.succeed(reset));
  const run = createPlanLimitedRunner({
    runSdkQuery: sdk.runSdkQuery,
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    allowExtraUsage: () => false,
    usageLookup: lookup,
  });
  const requests: Array<string> = [];
  const streamSimple: NonNullable<ProviderConfig["streamSimple"]> = (model, context, options) => {
    assert(resume);
    requests.push(JSON.stringify(context.messages));
    return createAgentSdkStream({
      model,
      context,
      options,
      run,
      publishReset: resume.beginInvocation(model),
    });
  };
  return {
    clock,
    sdk,
    lookup,
    requests,
    options: { streamSimple, extensions: [extension], mode: "rpc" as const },
  };
}

async function atSettlement(session: AgentSession, trigger: () => void): Promise<void> {
  const settled = Promise.withResolvers<undefined>();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_settled") {
      settled.resolve(undefined);
    }
  });
  try {
    trigger();
    await settled.promise;
  } finally {
    unsubscribe();
  }
}

function failedAssistant(entry: SessionEntry): boolean {
  return (
    entry.type === "message" &&
    entry.message.role === "assistant" &&
    entry.message.stopReason === "error"
  );
}

function resumeMarker(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === "claude-resume";
}

describe("SDK plan stop through the Claude bridge and Pi session", () => {
  test("binds the reset to the exact bridge failure Pi persisted, then keeps the task and omits the failure and marker", async () => {
    await withWorkspace(async (ws) => {
      vi.useFakeTimers({ now: wall, toFake: ["Date"] });
      try {
        const h = rig([
          () => textDelta(failedText),
          () => resultMessage({ is_error: true, terminal_reason: "blocking_limit" }),
        ]);
        await withOfflineSession(ws, h.options, async (session) => {
          await withStderr(async () => session.prompt(input));
          const entries = session.sessionManager.getEntries();
          const failed = entries.find((entry) => failedAssistant(entry));
          expect(failed).toMatchObject({
            type: "message",
            message: { content: [{ type: "text", text: failedText }] },
          });
          expect(entries.filter(({ type }) => type === "context_edit")).toMatchObject([
            { type: "context_edit", targetId: failed?.id, replacement: null },
          ]);
          expect(h.lookup).toHaveBeenCalledTimes(1);
          expect(h.clock.timerCount()).toBe(1);
          h.clock.advanceTo(delay - 1);
          expect(h.requests).toHaveLength(1);
          vi.setSystemTime(reset);
          await atSettlement(session, () => {
            h.clock.advanceTo(delay);
          });
          expect(h.lookup).toHaveBeenCalledTimes(2);
          expect(h.sdk.calls).toHaveLength(2);
          expect(h.requests).toHaveLength(2);
          expect(h.requests[1]).toContain(input);
          expect(h.requests[1]).not.toContain(failedText);
          expect(h.requests[1]).not.toContain("claude-resume");
          expect(
            session.sessionManager.getEntries().find((entry) => resumeMarker(entry)),
          ).toMatchObject({
            display: true,
          });
          expect(h.clock.timerCount()).toBe(0);
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  test("an SDK retry interruption after a rejected limit frame cannot produce a plan reset or context edit", async () => {
    await withWorkspace(async (ws) => {
      const h = rig([
        () => textDelta(failedText),
        () => ({
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", resetsAt: reset / 1000 },
        }),
        () => ({ type: "system", subtype: "api_retry" }),
      ]);
      await withOfflineSession(ws, h.options, async (session) => {
        await withStderr(async () => session.prompt(input));
        const entries = session.sessionManager.getEntries();
        expect(entries.findLast(({ type }) => type === "message")).toMatchObject({
          type: "message",
          message: { role: "assistant", stopReason: "error" },
        });
        expect(entries.filter(({ type }) => type === "context_edit")).toStrictEqual([]);
        expect(h.lookup).not.toHaveBeenCalled();
        expect(h.clock.timerCount()).toBe(0);
        h.clock.advanceTo(10 * delay);
        expect(h.requests).toHaveLength(1);
      });
    });
  });
});
