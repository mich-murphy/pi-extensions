import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Context, Effect } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { ClaudeUsageQueries, inspectClaudeUsage } from "../sdk-usage";
import type { UsageSdk } from "../sdk-usage";
import { ClaudeSdkVersionSources } from "../sdk-version-status";
import { withWorkspace } from "./support/workspace";
import { nextEventLoopTurn } from "./turn-fixture";

function usageSdk(alreadyAborted: boolean) {
  const observed = Promise.withResolvers<Promise<IteratorResult<SDKUserMessage>>>();
  const startSdk: UsageSdk = ({ prompt, options }) => {
    const controller = options?.abortController;
    assert(controller !== undefined);
    assert(typeof prompt !== "string");
    const iterator = prompt[Symbol.asyncIterator]();
    if (!alreadyAborted) {
      observed.resolve(iterator.next());
    }
    return {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
        subscription_type: "team",
        rate_limits_available: true,
        rate_limits: null,
        behaviors: null,
        session: {
          total_cost_usd: 0,
          total_api_duration_ms: 0,
          total_duration_ms: 0,
          total_lines_added: 0,
          total_lines_removed: 0,
          model_usage: {},
        },
      }),
      return: async () => {
        assert(controller.signal.aborted);
        if (alreadyAborted) {
          observed.resolve(iterator.next());
        }
        return { done: true, value: undefined };
      },
    };
  };
  return { layer: ClaudeUsageQueries.fromSdk(startSdk), result: observed.promise };
}

describe("Usage SDK query lifecycle", () => {
  test.each([false, true])(
    "ends the SDK idle prompt on abort (already aborted when first read: %s)",
    async (alreadyAborted) => {
      await withWorkspace(async ({ root }) => {
        const executable = join(root, "claude");
        await writeFile(executable, "offline executable fixture", { mode: 0o700 });
        process.env.PI_CLAUDE_PATH = executable;
        const { layer, result } = usageSdk(alreadyAborted);
        await expect(
          Effect.runPromise(inspectClaudeUsage().pipe(Effect.provide(layer))),
        ).resolves.toMatchObject({ subscriptionType: "team" });
        await expect(Promise.race([result, nextEventLoopTurn()])).resolves.toStrictEqual({
          done: true,
          value: undefined,
        });
      });
    },
  );

  test("reports the cause of startup failure when Claude is missing", async () => {
    await withWorkspace(async () => {
      const start = vi.fn<UsageSdk>();
      const program = inspectClaudeUsage().pipe(Effect.provide(ClaudeUsageQueries.fromSdk(start)));
      const cause: unknown = expect.objectContaining({ message: "claude executable not found" });
      await expect(Effect.runPromise(program)).rejects.toMatchObject({ operation: "start", cause });
      expect(start).not.toHaveBeenCalled();
    });
  });
});

async function readResetTimestamp(resetsAt: string) {
  return Effect.runPromise(
    inspectClaudeUsage().pipe(
      Effect.provide(
        ClaudeUsageQueries.fromStart(() => ({
          readUsage: async () => ({
            subscription_type: "max",
            rate_limits_available: true,
            rate_limits: { five_hour: { utilization: 5, resets_at: resetsAt } },
          }),
          close: async () => undefined,
        })),
      ),
    ),
  );
}

describe("Calendar timestamps in Claude usage responses", () => {
  test.each([
    "1200-02-29T00:00:00Z",
    "1896-02-29T23:59:59.123+23:59",
    "2000-02-29T00:00:00Z",
    "2004-02-29T00:00:00Z",
    "2024-02-29T00:00:00Z",
    "2030-02-01T00:00:00Z",
    "2030-02-10T00:00:00Z",
    "2030-04-01T00:00:00Z",
    "2030-04-10T00:00:00Z",
    "2030-01-10T13:20:10.2-02:05",
    "2030-01-30T00:00:00Z",
    "2030-12-01T00:00:00Z",
  ])("preserves valid timestamp %s", async (resetsAt) => {
    const status = await readResetTimestamp(resetsAt);
    expect(status.windows).toStrictEqual([{ name: "Current session", usedPercent: 5, resetsAt }]);
  });

  test.each(["1900-02-29T00:00:00Z", "prefix 2030-01-01T00:00:00Z", "2030-01-01T00:00:00Z suffix"])(
    "rejects invalid timestamp %s instead of displaying a reset time",
    async (resetsAt) => {
      await expect(readResetTimestamp(resetsAt)).rejects.toMatchObject({ operation: "parse" });
    },
  );
});

describe("Missing Claude services in Effect", () => {
  test("identifies the missing usage-query service", () => {
    expect(() => Context.getUnsafe(Context.empty(), ClaudeUsageQueries)).toThrow(
      "Service not found: pi-claude/sdk-usage/ClaudeUsageQueries",
    );
  });

  test("identifies the missing version-source service", () => {
    expect(() => Context.getUnsafe(Context.empty(), ClaudeSdkVersionSources)).toThrow(
      "Service not found: pi-claude/sdk-version-status/ClaudeSdkVersionSources",
    );
  });
});
