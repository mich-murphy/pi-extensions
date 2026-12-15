import { StringEnum } from "@earendil-works/pi-ai";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { Type } from "typebox";
import type { Static } from "typebox";
import { LAYERS } from "./ledger.ts";
import type { TriageVerdict } from "./ledger.ts";
import { ownPackages } from "./packages.ts";
import { decodeVerdict, TRIAGE_OWNER_ENV, TRIAGE_TOOL } from "./triage-verdict.ts";

const BELONGS_TO = ["pi-core", "user-project", "outside-service"] as const;

const PARAMETERS = Type.Object({
  decision: StringEnum(["fix", "not-ours", "duplicate", "cannot-reproduce", "upstream"] as const, {
    description:
      "fix: you changed files in this worktree. not-ours: the cause is outside this repository. duplicate: another group has the same cause. cannot-reproduce: you tried and could not reproduce the failure from the evidence. upstream: the cause is in an installed extension package from outside this repository.",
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
  tried: Type.Optional(
    Type.String({
      description: "cannot-reproduce only: what you ran or read to reproduce the failure.",
    }),
  ),
  missing: Type.Optional(
    Type.String({
      description:
        "cannot-reproduce only: the evidence that was missing and would let the failure be reproduced.",
    }),
  ),
  package: Type.Optional(
    Type.String({ description: "upstream only: the npm name of the package the cause is in." }),
  ),
  title: Type.Optional(
    Type.String({ description: "upstream only: the title of the issue to file on it." }),
  ),
  body: Type.Optional(
    Type.String({
      description: "upstream only: the issue body in Markdown, ready to file as written.",
    }),
  ),
});

export type TriageDetails =
  | { readonly valid: false }
  | { readonly valid: true; readonly verdict: TriageVerdict };

function fitVerdict(
  verdict: TriageVerdict,
  owner: string | undefined,
  own: ReadonlySet<string>,
): Result.Result<TriageVerdict, string> {
  if (verdict.decision === "upstream" && own.has(verdict.package)) {
    return Result.fail(
      `package: ${verdict.package} is in this repository, so fix it here or choose another decision`,
    );
  }

  if (verdict.decision === "fix" && owner !== undefined && !own.has(owner)) {
    return Result.fail(
      `decision: ${owner} is installed from outside this repository, so it can't be fixed here; return upstream`,
    );
  }

  return Result.succeed(verdict);
}

function checkVerdict(
  input: unknown,
  owner: string | undefined,
  own: ReadonlySet<string>,
): Result.Result<TriageVerdict, string> {
  return Result.flatMap(decodeVerdict(input), (verdict) => fitVerdict(verdict, owner, own));
}

function verdictResult(params: unknown): AgentToolResult<TriageDetails> {
  const decoded = checkVerdict(params, process.env[TRIAGE_OWNER_ENV], ownPackages());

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

export type TriageToolDefinition = Omit<
  ToolDefinition<typeof PARAMETERS, TriageDetails>,
  "execute"
> & {
  readonly execute: (
    toolCallId: string,
    params: Static<typeof PARAMETERS>,
  ) => Promise<AgentToolResult<TriageDetails>>;
};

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
