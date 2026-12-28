import { Result, Schema } from "effect";
import { modelCandidates } from "./candidates.ts";
import { RuleId, RuleSource } from "./contract.ts";
import type { RewriteInput } from "./contract.ts";
import type { OperationContext } from "./operations.ts";
import { readRewriteRule } from "./operations.ts";
import { runRewriteRule } from "./rewrite.ts";
import type { RewriteFailure, RewriteResult, RewriteTarget } from "./rewrite.ts";
import { catalogOf } from "./route.ts";
import { SampleRequest, sampleContext } from "./sample-request.ts";
import { problemsIn, sourceHash, strict } from "./settings.ts";
import type { Outcome } from "./store.ts";

const request = Schema.optionalKey(SampleRequest);
const decodeTest = Schema.decodeUnknownResult(
  Schema.Union([
    Schema.Struct({ source: RuleSource, request }),
    Schema.Struct({
      rule_id: Schema.Literals(["compact_git_diff", "compact_git_status", "compact_grep"]),
      kind: Schema.optionalKey(Schema.Literal("builtin")),
      request,
    }),
    Schema.Struct({ rule_id: RuleId, kind: Schema.optionalKey(Schema.Literal("custom")), request }),
  ]),
  strict,
);

type Test = Result.Result.Success<ReturnType<typeof decodeTest>>;

function resolveRule(test: Test, store: OperationContext["store"]): Outcome<RewriteTarget> {
  if ("source" in test) {
    return Result.succeed({ kind: "inline", source: test.source });
  }

  return Result.map(readRewriteRule(store, test.rule_id), (rule) =>
    rule.kind === "builtin"
      ? { kind: "builtin", rule_id: rule.rule_id, version: rule.version }
      : { kind: "custom", rule_id: rule.rule_id, version: rule.version, source: rule.source },
  );
}

function ruleIdentity(rule: RewriteTarget) {
  if (rule.kind === "builtin") {
    return { mode: "builtin" as const, ruleId: rule.rule_id, rulesetVersion: rule.version };
  }
  const sourceSha256 = sourceHash(rule.source);

  return rule.kind === "inline"
    ? { mode: "inline" as const, sourceSha256 }
    : { mode: "active" as const, ruleId: rule.rule_id, version: rule.version, sourceSha256 };
}

function cannotResolve(message: string) {
  return Result.succeed({ ok: false as const, phase: "resolve" as const, message });
}

function report(rule: RewriteTarget, result: Result.Result<RewriteResult, RewriteFailure>) {
  const identity = ruleIdentity(rule);
  const hash = "sourceSha256" in identity ? { sourceSha256: identity.sourceSha256 } : {};

  if (Result.isFailure(result)) {
    const { phase, message, rule_id } = result.failure;

    return Result.succeed({
      ok: false as const,
      phase,
      message,
      ...hash,
      ...(rule_id === undefined ? null : { details: { rule_id } }),
    });
  }
  const { context, diagnostics, impact } = result.success;

  return Result.succeed({
    ok: true as const,
    rule: identity,
    ...hash,
    rewritten: { context },
    impact,
    diagnostics,
  });
}

export async function testRewriteRule(
  body: unknown,
  { store, registry, runRule, signal }: OperationContext,
): Promise<Outcome<object>> {
  const decoded = decodeTest(body);
  if (Result.isFailure(decoded)) {
    return Result.fail({
      status: 400,
      error: "invalid_request",
      fields: problemsIn(decoded.failure.issue, "body"),
    });
  }
  const resolved = resolveRule(decoded.success, store);
  if (Result.isFailure(resolved)) {
    return resolved.failure.status === 404
      ? cannotResolve(`There is no active rewrite rule with the ID ${resolved.failure.id}.`)
      : Result.fail(resolved.failure);
  }
  const { request: sample } = decoded.success;
  const model = sample?.model ?? modelCandidates(registry.getAvailable())[0]?.routeId;
  if (model === undefined) {
    return cannotResolve("No models are available.");
  }
  if (sample?.model !== undefined && !catalogOf(registry).languageModels.has(model)) {
    const saved = store.listModels();
    if (Result.isFailure(saved)) {
      return Result.fail(saved.failure);
    }
    if (!saved.success.some(({ id }) => id === model)) {
      return cannotResolve(`There is no model with the ID ${model}.`);
    }
  }
  const input: RewriteInput = {
    request: {
      model,
      context: sampleContext(
        sample?.context,
        "This is a sample message for testing a rewrite rule.",
      ),
      options: sample?.options ?? {},
    },
  };

  return report(
    resolved.success,
    await runRewriteRule({ rule: resolved.success, input, runRule, signal }),
  );
}
