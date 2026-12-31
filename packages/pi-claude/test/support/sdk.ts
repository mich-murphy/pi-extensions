import type { HookJSONOutput, PostToolBatchHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { RunSdkQuery } from "../../sdk/runner";
import type { SdkQueryParameters } from "../runner-fixture";

export type SdkFrame = object | string | number | boolean | null | undefined;

export type SdkScript = {
  readonly steps: ReadonlyArray<(params: SdkQueryParameters) => SdkFrame | PromiseLike<SdkFrame>>;
  readonly open?: (params: SdkQueryParameters) => void;
  readonly close?: (params: SdkQueryParameters) => void | Promise<void>;
};

export function scriptedQuery(...scripts: ReadonlyArray<SdkScript>) {
  const calls: Array<SdkQueryParameters> = [];
  const pulls: Array<{ query: number; step: number }> = [];
  const returns: Array<{ query: number; aborted: boolean | undefined }> = [];
  const runSdkQuery: RunSdkQuery = (params) => {
    const query = calls.length;
    calls.push(params);
    const script = scripts[query];
    if (script === undefined) {
      throw new Error(`test setup: no script for SDK query ${query + 1}`);
    }
    script.open?.(params);
    let index = 0;
    let closed = false;
    const done = { done: true, value: undefined } as const;
    const iterator = {
      [Symbol.asyncIterator]() {
        return this;
      },
      async next() {
        const step = index++;
        pulls.push({ query, step });
        const run = script.steps[step];
        if (closed || run === undefined) {
          closed = true;
          return done;
        }
        return { done: false, value: await run(params) } as const;
      },
      async return() {
        closed = true;
        returns.push({ query, aborted: params.options?.abortController?.signal.aborted });
        await script.close?.(params);
        return done;
      },
    };
    return iterator;
  };
  return { runSdkQuery, calls, pulls, returns };
}

export async function deliverToolBatch(
  params: SdkQueryParameters,
  toolCalls: PostToolBatchHookInput["tool_calls"],
): Promise<HookJSONOutput> {
  const callback = params.options?.hooks?.PostToolBatch?.[0]?.hooks[0];
  if (callback === undefined) {
    throw new Error("test setup: PostToolBatch hook missing from SDK query options");
  }
  const input: PostToolBatchHookInput = {
    hook_event_name: "PostToolBatch",
    session_id: "offline",
    transcript_path: "/dev/null",
    cwd: params.options?.cwd ?? "/",
    tool_calls: toolCalls,
  };
  return callback(input, undefined, {
    signal: params.options?.abortController?.signal ?? new AbortController().signal,
  });
}
