import type { StopReason } from "@agentclientprotocol/sdk";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Runner } from "./process.ts";
import type { ChoosePermission, Progress, Step } from "./task.ts";

const parameters = Type.Object(
  {
    task: Type.String({
      minLength: 1,
      description:
        "A complete, self-contained task for Antigravity, with the goal, constraints and how to check the result.",
    }),
  },
  { additionalProperties: false },
);

export type Details = { readonly steps: ReadonlyArray<Step>; readonly stopReason?: StopReason };

export type TaskContext = Pick<ExtensionContext, "cwd" | "hasUI"> & {
  readonly ui: Pick<ExtensionContext["ui"], "select">;
};

export type PermissionContext = Pick<TaskContext, "hasUI" | "ui">;

export function permissionChooser(ctx: PermissionContext): ChoosePermission {
  return async (request, signal) => {
    const reject = request.options.find((option) => option.kind === "reject_once")?.optionId;

    if (!ctx.hasUI) {
      return reject;
    }

    const labels = request.options.map((option) => option.name);
    const title = request.toolCall.title ?? "a tool call";
    const picked = await ctx.ui.select(`Antigravity asks to run: ${title}`, labels, { signal });

    if (signal.aborted) {
      return undefined;
    }

    return request.options[labels.indexOf(picked ?? "")]?.optionId ?? reject;
  };
}

function summary(progress: Progress): string {
  const steps = progress.steps.map((step) => `- [${step.status}] ${step.title}`);
  const reply = progress.text.trim();
  const sections = [
    ...(steps.length === 0 ? [] : [`Antigravity steps:\n${steps.join("\n")}`]),
    reply === "" ? "Antigravity sent no reply text." : reply,
  ];

  return truncateTail(sections.join("\n\n"), {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  }).content;
}

export async function runAntigravity(
  run: Runner,
  ctx: TaskContext,
  task: string,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<Details> | undefined,
): Promise<AgentToolResult<Details> & { readonly isError?: boolean }> {
  const outcome = await run({
    cwd: ctx.cwd,
    task,
    signal,
    choosePermission: permissionChooser(ctx),
    onProgress: (progress) => {
      onUpdate?.({
        content: [{ type: "text", text: summary(progress) }],
        details: { steps: progress.steps },
      });
    },
  });
  const details = { steps: outcome.steps, stopReason: outcome.stopReason };
  const text = summary(outcome);

  return outcome.stopReason === "end_turn"
    ? { content: [{ type: "text", text }], details }
    : {
        content: [{ type: "text", text: `${text}\n\nAntigravity stopped: ${outcome.stopReason}.` }],
        details,
        isError: true,
      };
}

export function antigravityTool(run: Runner): ToolDefinition<typeof parameters, Details> {
  return {
    name: "antigravity",
    label: "Antigravity",
    description:
      "Hand a whole coding task to Google's Antigravity agent, which runs with its own tools, permission rules and the user's Antigravity sign-in in the current directory, and return its reply.",
    promptSnippet: "Delegate a whole coding task to Google's Antigravity agent",
    promptGuidelines: [
      "Use antigravity only when the user asks for Antigravity or Gemini to do a task, and give it the whole task in one call rather than single questions or steps.",
    ],
    parameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      return runAntigravity(run, ctx, params.task, signal, onUpdate);
    },
  };
}
