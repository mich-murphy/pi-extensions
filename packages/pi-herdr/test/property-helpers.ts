import assert from "node:assert/strict";
import type { ToolAnnotations, ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Hegel } from "@hegeldev/hegel";
import type { Settings, TestCase } from "@hegeldev/hegel";
import type { Effect, Schema } from "effect";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { expect } from "vitest";
import type { HerdrEnvironment, HerdrTransport } from "../client.ts";
import type {
  HerdrRegistration,
  HerdrToolResult,
  SessionHandler,
  ToolExecutionContext,
} from "../herdr.ts";
import { defaultHerdrResult } from "./fake-herdr.ts";

export type StoredTool = {
  readonly name: string;
  readonly description: string;
  readonly exposure: ToolExposure;
  readonly namespace: ToolNamespace;
  readonly annotations: ToolAnnotations;
  readonly promptGuidelines?: ReadonlyArray<string>;
  readonly parameters: TSchema;
  readonly outputSchema: TSchema;
  readonly execute: (
    toolCallId: string,
    params: Readonly<Record<string, Schema.Json>>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ToolExecutionContext,
  ) => Promise<HerdrToolResult>;
};

export type FakeHostOptions = {
  readonly active?: ReadonlyArray<string>;
  readonly all?: ReadonlyArray<string>;
  readonly codemodeMode?: string;
};

export async function assertHegelAsync(
  settings: Settings,
  body: (tc: TestCase) => Promise<void>,
): Promise<void> {
  await new Hegel(body).settings(settings).run();
  expect(true).toBe(true);
}

export function activeEnvironment(
  endpoint = "/tmp/unused.sock",
  overrides?: Partial<Extract<HerdrEnvironment, { readonly active: true }>>,
): Extract<HerdrEnvironment, { readonly active: true }> {
  return {
    active: true,
    endpoint,
    caller: { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1" },
    ...overrides,
  };
}

export function createFakeHost(options: FakeHostOptions = {}) {
  const tools = new Map<string, StoredTool>();
  const handlers = new Map<string, Array<SessionHandler>>();
  let active = [...(options.active ?? ["read", "bash"])];
  const all = [...(options.all ?? ["read", "bash", "codemode"])];

  const pi: HerdrRegistration = {
    registerTool: (tool) => {
      const entry: StoredTool = {
        name: tool.name,
        description: tool.description,
        exposure: tool.exposure,
        namespace: tool.namespace,
        annotations: tool.annotations,
        parameters: tool.parameters,
        outputSchema: tool.outputSchema,
        execute: async (toolCallId, params, signal, onUpdate, execCtx) =>
          tool.execute(toolCallId, Value.Parse(tool.parameters, params), signal, onUpdate, execCtx),
      };

      if (tool.promptGuidelines === undefined) {
        tools.set(tool.name, entry);
      } else {
        tools.set(tool.name, { ...entry, promptGuidelines: tool.promptGuidelines });
      }
    },
    on: (name, handler) => {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    getActiveTools: () => [...active],
    getAllTools: () => [
      ...all.map((name) => ({ name })),
      ...[...tools.keys()].map((name) => ({ name })),
    ],
    setActiveTools: (names) => {
      active = [...names];
    },
    getSettings: () =>
      options.codemodeMode === undefined ? {} : { codemode: { mode: options.codemodeMode } },
  };

  return {
    pi,
    tools,
    handlers,
    active: () => [...active],
    emit: (eventName: "session_start" | "session_shutdown") => {
      for (const handler of handlers.get(eventName) ?? []) {
        handler();
      }
    },
  };
}

export function stubTransport(
  handler: (method: string, params: unknown) => Effect.Effect<Schema.Json>,
): HerdrTransport {
  return {
    request: (method, params) => handler(method, params),
  };
}

export function defaultStubResult(method: string): Schema.Json {
  return (
    defaultHerdrResult({
      id: "stub",
      method,
      params: {},
    }) ?? { type: "ok" }
  );
}

export function requireTool(tools: Map<string, StoredTool>, name: string): StoredTool {
  const tool = tools.get(name);
  assert.ok(tool !== undefined, `missing tool ${name}`);

  return tool;
}
