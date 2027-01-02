import type {
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import type { BatchCall } from "./batch.ts";

const MAX_PARENTS = 64;
const MAX_CALLS = 256;

type Tracked = { readonly call: BatchCall; readonly started: number; ended: number | undefined };

type Scope = { readonly calls: Map<string, Tracked>; readonly errors: Set<string> };

export type NestedEnd = {
  readonly suppressed: boolean;
  readonly batch: ReadonlyArray<BatchCall> | undefined;
};

function rememberError(errors: Set<string>, error: string, name: string): void {
  if (errors.size === MAX_CALLS) {
    return;
  }

  const diagnostic = error.trim();
  errors.add(diagnostic === "" ? `Tool "${name}" failed` : diagnostic);
}

const decodeArgs = Schema.decodeUnknownOption(Schema.JsonObject);

export function createNestedTracker() {
  const scopes = new Map<string, Scope>();
  let ends = 0;

  const scopeOf = (parent: string): Scope => {
    const existing = scopes.get(parent);

    if (existing !== undefined) {
      return existing;
    }

    const scope: Scope = { calls: new Map(), errors: new Set() };
    scopes.set(parent, scope);
    const [oldest] = scopes.keys();

    if (scopes.size > MAX_PARENTS && oldest !== undefined) {
      scopes.delete(oldest);
    }

    return scope;
  };

  const start = (
    event: Pick<ToolExecutionStartEvent, "toolCallId" | "toolName" | "args" | "parentToolCallId">,
  ): void => {
    if (event.parentToolCallId === undefined) {
      return;
    }

    const scope = scopeOf(event.parentToolCallId);

    if (scope.calls.size === MAX_CALLS) {
      return;
    }

    const args = Option.getOrElse(decodeArgs(event.args), () => ({}));
    const call: BatchCall = { id: event.toolCallId, name: event.toolName, args };
    scope.calls.set(event.toolCallId, { call, started: ends, ended: undefined });
  };

  const end = (
    event: Pick<ToolExecutionEndEvent, "toolCallId" | "toolName" | "isError" | "parentToolCallId">,
    error: string,
  ): NestedEnd => {
    ends += 1;
    const errors = scopes.get(event.toolCallId)?.errors ?? new Set<string>();
    const suppressed = event.isError && [...errors].some((child) => error.includes(child));
    scopes.delete(event.toolCallId);

    if (event.parentToolCallId === undefined) {
      return { suppressed, batch: undefined };
    }

    const scope = scopeOf(event.parentToolCallId);
    if (event.isError) {
      rememberError(scope.errors, error, event.toolName);
    }
    const failing = scope.calls.get(event.toolCallId);

    if (failing === undefined) {
      return { suppressed, batch: [] };
    }

    failing.ended = ends;

    const batch = [...scope.calls.values()].flatMap((sibling) =>
      sibling.ended === undefined || sibling.ended > failing.started ? [sibling.call] : [],
    );

    return { suppressed, batch };
  };

  return { start, end };
}
