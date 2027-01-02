import { once } from "node:events";
import process from "node:process";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Context, Duration, Effect, Layer, Result, Schema } from "effect";
import { resolveClaudeExecutable } from "./sdk/claude-executable";
import { subscriptionEnvironment } from "./sdk/subscription-environment";

const OFFSET_DATE_TIME =
  /^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

const usageWindowFields = {
  utilization: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  resets_at: Schema.NullOr(Schema.String.check(Schema.isPattern(OFFSET_DATE_TIME))),
};

const usageWindowSchema = Schema.Struct(usageWindowFields);

const modelScopedWindowSchema = Schema.Struct({
  ...usageWindowFields,
  display_name: Schema.NonEmptyString,
});

const rateLimitsSchema = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(usageWindowSchema)),
  seven_day: Schema.optional(Schema.NullOr(usageWindowSchema)),
  seven_day_oauth_apps: Schema.optional(Schema.NullOr(usageWindowSchema)),
  seven_day_opus: Schema.optional(Schema.NullOr(usageWindowSchema)),
  seven_day_sonnet: Schema.optional(Schema.NullOr(usageWindowSchema)),
  model_scoped: Schema.optional(Schema.Array(modelScopedWindowSchema)),
  extra_usage: Schema.optional(Schema.NullOr(Schema.Struct({ is_enabled: Schema.Boolean }))),
});

const decodeUsageResponse = Schema.decodeUnknownResult(
  Schema.Struct({
    subscription_type: Schema.NullOr(Schema.String),
    rate_limits_available: Schema.Boolean,
    rate_limits: Schema.NullOr(rateLimitsSchema),
  }),
);

export type ClaudeUsageWindow = {
  readonly name: string;
  readonly usedPercent: number | null;
  readonly resetsAt: string | null;
};

export type ClaudeUsageStatus = {
  readonly subscriptionType: string | null;
  readonly rateLimitsAvailable: boolean;
  readonly windows: ReadonlyArray<ClaudeUsageWindow>;
  readonly reportedWindows: ReadonlyArray<ClaudeUsageWindow>;
  readonly extraUsageEnabled: boolean | null;
};

const UsageInspectionOperation = Schema.Literals([
  "start",
  "read",
  "parse",
  "close",
  "unavailable",
]);

const USAGE_FAILURE_MESSAGES: Readonly<Record<typeof UsageInspectionOperation.Type, string>> = {
  start: "Could not start a Claude session to read usage.",
  read: "Claude did not return usage data.",
  parse: "Claude returned usage data in a format pi-claude does not recognize.",
  close: "Could not close the Claude usage session. Restart Pi if `claude` keeps running.",
  unavailable: "Claude plan usage is unavailable.",
};

class ClaudeUsageInspectionError extends Schema.TaggedError<ClaudeUsageInspectionError>()(
  "ClaudeUsageInspectionError",
  {
    operation: UsageInspectionOperation,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return USAGE_FAILURE_MESSAGES[this.operation];
  }
}

class ClaudeUsageTimeoutError extends Schema.TaggedError<ClaudeUsageTimeoutError>()(
  "ClaudeUsageTimeoutError",
  {
    timeout: Schema.Duration,
  },
) {
  override get message(): string {
    return `Timed out after ${Duration.format(this.timeout)} waiting for Claude usage.`;
  }
}

export type ClaudeUsageQuery = {
  readonly readUsage: () => Promise<Schema.Json>;
  readonly close: () => Promise<void>;
};

export type StartClaudeUsageQuery = (abortController: AbortController) => ClaudeUsageQuery;

// oxlint-disable-next-line eslint/require-yield -- The idle prompt sends no message; it only holds SDK input open until abort.
async function* idlePrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  if (signal.aborted) {
    return;
  }

  await once(signal, "abort");
}

function requireClaudeExecutable(): string {
  const executable = resolveClaudeExecutable(process.env);

  if (executable === undefined) {
    throw new Error("claude executable not found");
  }

  return executable;
}

export type UsageSdk = (
  input: Parameters<typeof query>[0],
) => Pick<
  ReturnType<typeof query>,
  "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET" | "return"
>;

function startClaudeUsageQuery(
  abortController: AbortController,
  startSdk: UsageSdk,
): ClaudeUsageQuery {
  const sdkQuery = startSdk({
    prompt: idlePrompt(abortController.signal),
    options: {
      abortController,
      cwd: process.cwd(),
      pathToClaudeCodeExecutable: requireClaudeExecutable(),
      env: { ...subscriptionEnvironment() },
      persistSession: false,
      settingSources: [],
      tools: [],
      strictMcpConfig: true,
      skills: [],
    },
  });

  return {
    readUsage: async () =>
      sdkQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
    close: async () => {
      await sdkQuery.return();
    },
  };
}

export class ClaudeUsageQueries extends Context.Service<
  ClaudeUsageQueries,
  {
    readonly start: (
      abortController: AbortController,
    ) => Effect.Effect<ClaudeUsageQuery, ClaudeUsageInspectionError>;
  }
>()("pi-claude/sdk-usage/ClaudeUsageQueries") {
  static fromStart(startQuery: StartClaudeUsageQuery): Layer.Layer<ClaudeUsageQueries> {
    return Layer.succeed(
      ClaudeUsageQueries,
      ClaudeUsageQueries.of({
        start: Effect.fn("ClaudeUsageQueries.start")(function* (abortController: AbortController) {
          return yield* Effect.try({
            try: () => startQuery(abortController),
            catch: (cause) => new ClaudeUsageInspectionError({ operation: "start", cause }),
          });
        }),
      }),
    );
  }

  static fromSdk(startSdk: UsageSdk): Layer.Layer<ClaudeUsageQueries> {
    return ClaudeUsageQueries.fromStart((abortController) =>
      startClaudeUsageQuery(abortController, startSdk),
    );
  }

  static readonly layer: Layer.Layer<ClaudeUsageQueries> = ClaudeUsageQueries.fromSdk(query);
}

function parseUsageResponse(
  parsed: ReturnType<typeof decodeUsageResponse>,
): Result.Result<ClaudeUsageStatus, ClaudeUsageInspectionError> {
  if (Result.isFailure(parsed)) {
    return Result.fail(
      new ClaudeUsageInspectionError({ operation: "parse", cause: parsed.failure }),
    );
  }

  const limits = parsed.success.rate_limits;

  const reportedWindows = [
    { name: "Current session", window: limits?.five_hour },
    { name: "All models weekly", window: limits?.seven_day },
    { name: "OAuth apps weekly", window: limits?.seven_day_oauth_apps },
    { name: "Opus weekly", window: limits?.seven_day_opus },
    { name: "Sonnet weekly", window: limits?.seven_day_sonnet },
    ...(limits?.model_scoped ?? []).map((window) => ({
      name: `${window.display_name} weekly`,
      window,
    })),
  ].flatMap(({ name, window }) =>
    window ? [{ name, usedPercent: window.utilization, resetsAt: window.resets_at }] : [],
  );

  const names = new Set<string>();

  const windows = reportedWindows.filter((window) => {
    const name = window.name.toLowerCase();

    if (names.has(name)) {
      return false;
    }

    names.add(name);

    return true;
  });

  return Result.succeed({
    subscriptionType: parsed.success.subscription_type,
    rateLimitsAvailable: parsed.success.rate_limits_available,
    windows,
    reportedWindows,
    extraUsageEnabled: limits?.extra_usage?.is_enabled ?? null,
  });
}

export const inspectClaudeUsage = Effect.fn("inspectClaudeUsage")(function* (
  timeout: Duration.Input = "10 seconds",
  ignoreCloseFailure?: boolean,
) {
  const queries = yield* ClaudeUsageQueries;

  return yield* Effect.acquireUseRelease(
    Effect.suspend(() => {
      const abortController = new AbortController();

      return queries
        .start(abortController)
        .pipe(Effect.map((usageQuery) => ({ abortController, usageQuery })));
    }),
    ({ usageQuery }) =>
      Effect.tryPromise({
        try: async () => decodeUsageResponse(await usageQuery.readUsage()),
        catch: (cause) => new ClaudeUsageInspectionError({ operation: "read", cause }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(
              new ClaudeUsageTimeoutError({ timeout: Duration.fromInputUnsafe(timeout) }),
            ),
        }),
        Effect.flatMap((response) => Effect.fromResult(parseUsageResponse(response))),
      ),
    ({ abortController, usageQuery }) =>
      Effect.sync(() => {
        abortController.abort();
      }).pipe(
        Effect.andThen(Effect.tryPromise(async () => usageQuery.close())),
        Effect.timeout(timeout),
        Effect.mapError((cause) => new ClaudeUsageInspectionError({ operation: "close", cause })),
        (close) => (ignoreCloseFailure === true ? Effect.ignore(close) : close),
      ),
  );
});

export const blockedUntil = Effect.fn("blockedUntil")(function* (modelId: string) {
  const status = yield* inspectClaudeUsage("10 seconds", true);
  const resets = status.reportedWindows
    .filter(({ name, usedPercent }) => {
      const families = name.toLowerCase().match(/fable|haiku|opus|sonnet/gu);
      const applies = families?.some((family) => modelId.includes(family)) ?? true;
      return applies && usedPercent === 100;
    })
    .map(({ resetsAt }) => (resetsAt === null ? Number.NaN : Date.parse(resetsAt)));

  if (
    !status.rateLimitsAvailable ||
    status.reportedWindows.length === 0 ||
    resets.some((reset) => Number.isNaN(reset))
  ) {
    return yield* new ClaudeUsageInspectionError({ operation: "unavailable" });
  }

  return Math.max(0, ...resets);
});

export type UsageLookup = (
  modelId: string,
) => Effect.Effect<number, Effect.Error<ReturnType<typeof blockedUntil>>>;

export function isTemporaryUsageError(error: Effect.Error<ReturnType<UsageLookup>>): boolean {
  return error._tag === "ClaudeUsageTimeoutError" || error.operation === "read";
}

function remainingPercent(usedPercent: number): number {
  return Math.round((100 - usedPercent) * 100) / 100;
}

function formatResetTime(resetsAt: string | null): string {
  if (resetsAt === null) {
    return "reset time unavailable";
  }

  const formatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

  return `resets ${formatter.format(new Date(resetsAt))}`;
}

export function formatClaudeUsageStatus(status: ClaudeUsageStatus): string {
  if (!status.rateLimitsAvailable) {
    return "Claude plan usage is unavailable for the current authentication method.";
  }

  if (status.windows.length === 0) {
    return "Claude returned no plan usage windows.";
  }

  const lines = status.windows.map((window) => {
    const remaining =
      window.usedPercent === null
        ? "remaining usage unavailable"
        : `${remainingPercent(window.usedPercent)}% remaining`;

    return `${window.name}: ${remaining}, ${formatResetTime(window.resetsAt)}`;
  });

  if (status.extraUsageEnabled !== null) {
    lines.push(`Extra usage: ${status.extraUsageEnabled ? "enabled" : "disabled"}`);
  }

  return lines.join("\n");
}
