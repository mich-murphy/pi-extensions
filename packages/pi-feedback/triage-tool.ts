import { StringEnum } from "@earendil-works/pi-ai";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { Type } from "typebox";
import { LAYERS } from "./ledger.ts";
import type { TriageVerdict } from "./ledger.ts";
import { decodeVerdict, TRIAGE_TOOL } from "./triage-verdict.ts";

const BELONGS_TO = ["pi-core", "user-project", "outside-service"] as const;

const PARAMETERS = Type.Object({
  decision: StringEnum(["fix", "not-ours", "duplicate", "needs-human"] as const, {
    description:
      "fix: you changed files in this worktree. not-ours: the cause is outside this repository. duplicate: another group has the same cause. needs-human: you can't decide without the user.",
  }),
  layer: Type.Optional(
    StringEnum(LAYERS, { description: "fix only: the layer your change works at." }),
  ),
  summary: Type.Optional(
    Type.String({ description: "fix only: one line, used as the commit subject." }),
  ),
  files: Type.Optional(
    Type.Array(Type.String(), { description: "fix only: the files you changed." }),
  ),
  belongsTo: Type.Optional(
    StringEnum(BELONGS_TO, { description: "not-ours only: where the cause belongs." }),
  ),
  reason: Type.Optional(Type.String({ description: "not-ours only: the evidence for it." })),
  of: Type.Optional(
    Type.String({ description: "duplicate only: the 12-hex-digit ID of the other group." }),
  ),
  question: Type.Optional(
    Type.String({ description: "needs-human only: the one question the user must answer." }),
  ),
});

export type TriageDetails =
  | { readonly valid: false }
  | { readonly valid: true; readonly verdict: TriageVerdict };

function verdictResult(params: unknown): AgentToolResult<TriageDetails> {
  const decoded = decodeVerdict(params);

  if (Result.isFailure(decoded)) {
    return {
      content: [{ type: "text", text: `Invalid verdict: ${decoded.failure}. Call again.` }],
      details: { valid: false },
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: "Verdict recorded. Stop now." }],
    details: { valid: true, verdict: decoded.success },
    terminate: true,
  };
}

export type TriageToolDefinition = ToolDefinition<typeof PARAMETERS, TriageDetails>;

export type TriageRegistration = {
  readonly registerTool: (tool: TriageToolDefinition) => void;
};

export function registerTriageTool(pi: TriageRegistration): void {
  pi.registerTool({
    name: TRIAGE_TOOL,
    label: "Triage verdict",
    description:
      "Record your verdict on the feedback group. Call it exactly once, as your last action. Give only the fields of your decision.",
    promptSnippet: "End the triage with one schema-checked verdict",
    parameters: PARAMETERS,
    execute: async (_toolCallId, params) => verdictResult(params),
  });
}
