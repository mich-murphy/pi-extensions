import { Result, Schema, SchemaIssue } from "effect";
import { TriageVerdict } from "./ledger.ts";
import type { TriageVerdict as Verdict } from "./ledger.ts";

export const TRIAGE_TOOL = "triage_verdict";

export const MAX_INVALID_VERDICTS = 3;

export const TRIAGE_ENV = "PI_FEEDBACK_TRIAGE";

export const TRIAGE_OWNER_ENV = "PI_FEEDBACK_TRIAGE_OWNER";

const decode = Schema.decodeUnknownResult(TriageVerdict, { onExcessProperty: "error" });
const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

function describe(issue: SchemaIssue.Issue): string {
  return formatIssue(issue)
    .issues.map(({ path, message }) =>
      [(path ?? []).map(String).join("."), message].filter(Boolean).join(": "),
    )
    .join("; ");
}

export function decodeVerdict(input: unknown): Result.Result<Verdict, string> {
  return Result.mapError(decode(input), (error) => describe(error.issue));
}
