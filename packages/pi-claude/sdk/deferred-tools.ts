import { BUILTIN_TOOL_NAMES } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { Tool } from "@earendil-works/pi-ai";
import { Result } from "effect";
import { z } from "zod";
import { isOneOf } from "../../shared/is-one-of.ts";
import type { DeferredCall, RejectedToolIdentity } from "../bridge";
import { VALIDATION_ERROR_TOOL } from "../validation-recovery";
import type { CatalogTool } from "./tool-catalog";

const DEFERRED_PI_CALL_HANDLER = async () => ({
  content: [
    {
      type: "text" as const,
      text: "The tool did not run: Claude Code did not pass this call to Pi.",
    },
  ],
  isError: true,
});

const MAX_PARAMETERS_CHARS = 4000;
const cleanToolArguments = z.record(z.string(), z.json());

type ToolInvocation = Pick<PreToolUseHookInput, "tool_use_id" | "tool_name" | "tool_input">;

function isBuiltin(toolName: string): boolean {
  return isOneOf(BUILTIN_TOOL_NAMES, toolName);
}

function piArguments(tool: CatalogTool, id: string, input: unknown) {
  return Result.getOrUndefined(
    Result.try(() => {
      const args = cleanToolArguments.parse(
        validateToolArguments(tool.declaration, {
          type: "toolCall",
          id,
          name: tool.declaration.name,
          arguments: cleanToolArguments.parse(input),
        }),
      );

      tool.schema.parse(args);

      return args;
    }),
  );
}

function parametersLine(parameters: Tool["parameters"]): string {
  const json = JSON.stringify(parameters) ?? "{}";

  const bounded =
    json.length > MAX_PARAMETERS_CHARS
      ? `${json.slice(0, MAX_PARAMETERS_CHARS)}…[truncated]`
      : json;

  return `\nParameters (JSON Schema): ${bounded}`;
}

export function createDeferredPiTools(
  catalog: ReadonlyArray<CatalogTool>,
  onFallback?: () => void,
) {
  return catalog.map(({ declaration, mcpName, schema, degraded }) => ({
    name: mcpName,
    description:
      (mcpName === declaration.name
        ? declaration.description
        : `Pi tool ${JSON.stringify(declaration.name)}. ${declaration.description}`) +
      (degraded === true ? parametersLine(declaration.parameters) : ""),
    inputSchema: schema,
    handler: async () => {
      onFallback?.();

      return DEFERRED_PI_CALL_HANDLER();
    },
  }));
}

export type DeferredCallCapture = {
  readonly hook: HookCallback;
  readonly batchHook: HookCallback;
  readonly batchStopped: boolean;

  readonly calls: ReadonlyArray<DeferredCall>;
  readonly invalidGatewayCalls: number;
  readonly unexpectedToolCalls: number;
  readonly uncapturedBatchCalls: number;
  readonly sdkRejectedCalls: number;
};

function unexpectedToolIdentity(
  catalog: ReadonlyArray<CatalogTool>,
  toolName: string,
): RejectedToolIdentity {
  const builtin = BUILTIN_TOOL_NAMES.find((name) => name === toolName);

  if (builtin !== undefined) {
    return { kind: "sdk_builtin", attemptedToolName: builtin };
  }

  const piName = catalog.find((entry) => entry.declaration.name === toolName)?.declaration.name;

  if (piName !== undefined) {
    return { kind: "bare_pi", attemptedToolName: piName };
  }

  return { kind: "unrecognized" };
}

export function createDeferredCallCapture(
  catalog: ReadonlyArray<CatalogTool>,
): DeferredCallCapture {
  const calls = new Map<string, DeferredCall>();
  let invalidCalls = 0;
  let unexpectedToolCalls = 0;
  let batchStopped = false;
  let lifecycleCalls = 0;
  let sdkRejectedCalls = 0;

  const rejectionReason = (known: boolean, valid: boolean, handedToPi: boolean) => {
    if (!known) {
      unexpectedToolCalls += 1;

      return "unexpected_sdk_tool";
    }

    if (valid) {
      lifecycleCalls += 1;

      return "uncaptured_tool_batch";
    }

    if (handedToPi) {
      invalidCalls += 1;

      return "invalid_tool_input";
    }

    sdkRejectedCalls += 1;

    return "sdk_input_rejected";
  };

  const capture = (
    { tool_use_id: id, tool_name: toolName, tool_input: input }: ToolInvocation,
    preToolUse: boolean,
  ): void => {
    if (calls.has(id)) {
      return;
    }

    const declared = catalog.find((entry) => entry.sdkName === toolName);

    const bare =
      preToolUse || declared !== undefined || isBuiltin(toolName)
        ? undefined
        : catalog.find((entry) => entry.declaration.name === toolName);

    const selected = declared ?? bare;
    const handedToPi = preToolUse || bare !== undefined;
    const args = selected === undefined ? undefined : piArguments(selected, id, input);

    if (selected !== undefined && args !== undefined && handedToPi) {
      calls.set(id, { id, name: selected.declaration.name, arguments: args });

      return;
    }

    calls.set(id, {
      id,
      name: VALIDATION_ERROR_TOOL,
      arguments: { error: rejectionReason(selected !== undefined, args !== undefined, handedToPi) },
      rejection: declared
        ? { kind: "declared", attemptedToolName: declared.sdkName }
        : unexpectedToolIdentity(catalog, toolName),
    });
  };

  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") {
      return {};
    }

    capture(input, true);

    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } };
  };

  const batchHook: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolBatch") {
      return {};
    }

    for (const call of input.tool_calls) {
      capture(call, false);
    }

    batchStopped = true;

    return { continue: false, stopReason: "Stopped so that Pi can run the requested tools." };
  };

  return {
    hook,
    batchHook,
    get batchStopped() {
      return batchStopped;
    },
    get calls() {
      return [...calls.values()];
    },
    get sdkRejectedCalls() {
      return sdkRejectedCalls;
    },
    get uncapturedBatchCalls() {
      return lifecycleCalls;
    },
    get invalidGatewayCalls() {
      return invalidCalls;
    },
    get unexpectedToolCalls() {
      return unexpectedToolCalls;
    },
  };
}
