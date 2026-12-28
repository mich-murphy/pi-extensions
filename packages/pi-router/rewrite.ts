import { isDeepStrictEqual } from "node:util";
import { Result } from "effect";
import { applyBuiltinRewriteRules } from "./builtin-rewrite-rules.ts";
import type { RewriteInput, RewriteRuleSelection, RunRule } from "./contract.ts";
import { estimateInputTokens } from "./request-input.ts";
import { readRewriteOutput, rebuildMessages } from "./rewrite-input.ts";
import { sourceHash } from "./settings.ts";

export type RewriteTarget =
  | (Extract<RewriteRuleSelection, { kind: "builtin" }> & { version: number })
  | (Extract<RewriteRuleSelection, { kind: "custom" }> & { version: number; source: string })
  | { kind: "inline"; source: string };
export type SelectedRewriteRule = Exclude<RewriteTarget, { kind: "inline" }> & { priority: number };

export type RewriteResult = {
  context: RewriteInput["request"]["context"];
  diagnostics: { loadMs: number; runMs: number };
  impact: {
    policyId: string;
    policyVersion: number;
    policySourceSha256?: string;
    changed: boolean;
    estimatedInputTokensBefore: number;
    estimatedInputTokensAfter: number;
    estimatedInputTokensDelta: number;
    messagesBefore: number;
    messagesAfter: number;
    systemPromptChanged: boolean;
  };
};

export type RewriteFailure = {
  phase: "resolve" | "setup" | "load" | "execute" | "invalid_output" | "aborted";
  message: string;
  rule_id?: string;
};

type Context = RewriteResult["context"];
type Diagnostics = RewriteResult["diagnostics"];
type Rewritten = Pick<RewriteResult, "context" | "diagnostics">;

function measured(
  original: Context,
  rewritten: Rewritten,
  policy: Pick<RewriteResult["impact"], "policyId" | "policyVersion" | "policySourceSha256">,
): RewriteResult {
  const { context } = rewritten;
  const before = estimateInputTokens(rebuildMessages(original));
  const after = estimateInputTokens(rebuildMessages(context));
  const systemPromptChanged = original.systemPrompt !== context.systemPrompt;
  return {
    ...rewritten,
    impact: {
      ...policy,
      changed: systemPromptChanged || !isDeepStrictEqual(original.messages, context.messages),
      estimatedInputTokensBefore: before,
      estimatedInputTokensAfter: after,
      estimatedInputTokensDelta: after - before,
      messagesBefore: original.messages.length,
      messagesAfter: context.messages.length,
      systemPromptChanged,
    },
  };
}

export function rewriteOrder(a: { priority: number; rule_id: string }, b: typeof a): number {
  return a.priority - b.priority || Number(a.rule_id > b.rule_id) - Number(a.rule_id < b.rule_id);
}

async function execute({ rule, input, runRule, signal }: Parameters<typeof runRewriteRule>[0]) {
  signal?.throwIfAborted();
  if (rule.kind === "builtin") {
    const start = performance.now();
    const value = applyBuiltinRewriteRules(input, { enabled: [rule.rule_id] });
    return {
      ok: true as const,
      value,
      loadMs: 0,
      runMs: performance.now() - start,
    };
  }
  const result = await runRule(rule.source, { method: "rewrite", input }, signal);
  signal?.throwIfAborted();
  return result;
}

async function apply(
  job: Parameters<typeof runRewriteRule>[0],
): Promise<Result.Result<Rewritten, RewriteFailure>> {
  const { rule, input, signal } = job;
  const identity = rule.kind === "inline" ? {} : { rule_id: rule.rule_id };
  function fail(phase: RewriteFailure["phase"], message: string) {
    return Result.fail({ phase, message, ...identity });
  }

  function parse(value: unknown, diagnostics: Diagnostics) {
    const context = readRewriteOutput(input.request.context, value);
    return Result.isFailure(context)
      ? fail("invalid_output", context.failure)
      : Result.succeed({ context: context.success, diagnostics });
  }

  try {
    const run = await execute(job);
    return run.ok
      ? parse(run.value, { loadMs: run.loadMs, runMs: run.runMs })
      : fail(run.phase, run.message);
  } catch (error) {
    return signal?.aborted === true
      ? fail("aborted", "The request was cancelled.")
      : fail("execute", error instanceof Error ? error.message : String(error));
  }
}

export async function runSelectedRewriteRules(job: {
  input: RewriteInput & { profile: NonNullable<RewriteInput["profile"]> };
  rules: ReadonlyArray<SelectedRewriteRule>;
  runRule: RunRule;
  signal?: AbortSignal | undefined;
}): Promise<Result.Result<RewriteResult, RewriteFailure>> {
  const { input, rules: selected } = job;
  const original = input.request.context;
  async function next(
    rules: ReadonlyArray<SelectedRewriteRule>,
    soFar: Rewritten,
  ): Promise<Result.Result<RewriteResult, RewriteFailure>> {
    const [rule, ...remaining] = rules;
    if (rule === undefined) {
      return Result.succeed(
        measured(original, soFar, { policyId: input.profile.id, policyVersion: 0 }),
      );
    }
    const result = await apply({
      ...job,
      rule,
      input: { ...input, request: { ...input.request, context: soFar.context } },
    });
    if (Result.isFailure(result)) {
      return Result.fail(result.failure);
    }
    const { context, diagnostics } = result.success;
    return next(remaining, {
      context,
      diagnostics: {
        loadMs: soFar.diagnostics.loadMs + diagnostics.loadMs,
        runMs: soFar.diagnostics.runMs + diagnostics.runMs,
      },
    });
  }
  return next(selected.toSorted(rewriteOrder), {
    context: original,
    diagnostics: { loadMs: 0, runMs: 0 },
  });
}

export async function runRewriteRule(job: {
  rule: RewriteTarget;
  input: RewriteInput;
  runRule: RunRule;
  signal?: AbortSignal | undefined;
}): Promise<Result.Result<RewriteResult, RewriteFailure>> {
  const { input, rule } = job;
  const result = await apply(job);
  return Result.map(result, (rewritten) =>
    measured(input.request.context, rewritten, {
      policyId: rule.kind === "inline" ? "inline" : rule.rule_id,
      policyVersion: rule.kind === "inline" ? 0 : rule.version,
      ...(rule.kind === "builtin" ? null : { policySourceSha256: sourceHash(rule.source) }),
    }),
  );
}
