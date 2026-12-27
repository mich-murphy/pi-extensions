import { Option, Result, Schema } from "effect";
import { CLASSIFY_LIMIT_BYTES, ClassifyRequest, Decision } from "./contract.ts";
import type {
  Candidate,
  Classification,
  ConfigSchema,
  FieldProblem,
  RuleInput,
  RunRule,
} from "./contract.ts";
import { shorten } from "./failure.ts";
import { checkConfig, isRecord } from "./settings.ts";

export type CustomRuleJob = {
  readonly source: string;
  readonly configSchema: ConfigSchema;
  readonly input: RuleInput;
  readonly runRule: RunRule;
  readonly classify: (request: ClassifyRequest["classify"]) => Promise<Classification>;
  readonly signal?: AbortSignal | undefined;
};

export type RunDetails = {
  readonly diagnostics?: {
    readonly loadMs: number;
    readonly runMs: number;
    readonly classifyMs?: number;
  };
  readonly classification?: Classification;
};

export type CustomRuleOutcome = RunDetails &
  (
    | { readonly ok: true; readonly decision: Decision; readonly candidate: Candidate }
    | {
        readonly ok: false;
        readonly phase: "configuration" | "setup" | "load" | "execute" | "decision" | "aborted";
        readonly message: string;
        readonly fields?: ReadonlyArray<FieldProblem>;
      }
  );

const decodeDecision = Schema.decodeUnknownOption(Decision);
const decodeClassifyRequest = Schema.decodeUnknownOption(ClassifyRequest);

function asksForClassification(value: unknown): boolean {
  return isRecord(value) && Object.hasOwn(value, "classify");
}

function checkClassifyRequest(value: unknown): Result.Result<ClassifyRequest["classify"], string> {
  if (Buffer.byteLength(JSON.stringify(value)) > CLASSIFY_LIMIT_BYTES) {
    return Result.fail(`The rule's classify payload is larger than ${CLASSIFY_LIMIT_BYTES} bytes.`);
  }

  const request = Option.getOrUndefined(decodeClassifyRequest(value));

  return request === undefined
    ? Result.fail("The rule returned an invalid classify payload.")
    : Result.succeed(request.classify);
}

function invalidDecision(message: string, details: RunDetails): CustomRuleOutcome {
  return { ok: false, phase: "decision", message, ...details };
}

function checkDecision(
  value: unknown,
  candidates: ReadonlyArray<Candidate>,
  details: RunDetails,
): CustomRuleOutcome {
  const decision = Option.getOrUndefined(decodeDecision(value));

  if (decision === undefined) {
    return invalidDecision("The rule must return { candidateId, reason? }.", details);
  }

  const candidate = candidates.find(({ id }) => id === decision.candidateId);

  if (candidate === undefined) {
    const id = shorten(decision.candidateId);

    return invalidDecision(`The rule returned an unknown candidate: ${id}`, details);
  }

  const { candidateId, reason } = decision;

  return {
    ok: true,
    decision: { candidateId, ...(reason === undefined ? null : { reason: shorten(reason) }) },
    candidate,
    ...details,
  };
}

export async function runCustomRule(job: CustomRuleJob): Promise<CustomRuleOutcome> {
  const { source, input, runRule, signal } = job;
  const fields = checkConfig(job.configSchema, input.profile.routing.config);

  if (fields.length > 0) {
    return {
      ok: false,
      phase: "configuration",
      message: "The settings don't fit this version of the rule.",
      fields,
    };
  }

  const first = await runRule(source, { method: "route", input }, signal);

  if (!first.ok) {
    return first;
  }

  const { loadMs, runMs } = first;

  if (!asksForClassification(first.value)) {
    return checkDecision(first.value, input.candidates, { diagnostics: { loadMs, runMs } });
  }

  const request = checkClassifyRequest(first.value);

  if (Result.isFailure(request)) {
    return invalidDecision(request.failure, { diagnostics: { loadMs, runMs } });
  }

  const startedAt = performance.now();
  const classification = await job.classify(request.success);
  const classifyMs = performance.now() - startedAt;
  const second = await runRule(source, { method: "afterClassify", input, classification }, signal);

  if (!second.ok) {
    return { ...second, classification, diagnostics: { loadMs, runMs, classifyMs } };
  }

  const details = {
    classification,
    diagnostics: { loadMs: loadMs + second.loadMs, runMs: runMs + second.runMs, classifyMs },
  };

  return asksForClassification(second.value)
    ? invalidDecision("afterClassify can't ask for another classification.", details)
    : checkDecision(second.value, input.candidates, details);
}
