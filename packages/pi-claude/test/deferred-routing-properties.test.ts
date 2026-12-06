import { BUILTIN_TOOL_NAMES, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import type { HookCallback, PostToolBatchToolCall } from "@anthropic-ai/claude-agent-sdk";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { DeferredCall, RejectedToolIdentity } from "../bridge";
import { createDeferredCallCapture } from "../sdk/deferred-tools";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { compileToolCatalog } from "../sdk/tool-catalog";
import { VALIDATION_ERROR_TOOL } from "../validation-recovery";
import type { ValidationInput } from "../validation-recovery";
import {
  deliverToolUse,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
} from "./fixtures";

function declaration(name: string) {
  return { name, description: "inert fixture", parameters: Type.Object({ n: Type.Integer() }) };
}

function batchCall(id: string, name: string, input: unknown): PostToolBatchToolCall {
  return { tool_use_id: id, tool_name: name, tool_input: input };
}

async function batch(hook: HookCallback, toolCalls: Array<PostToolBatchToolCall>) {
  return hook(
    {
      session_id: "offline",
      transcript_path: "/dev/null",
      cwd: "/",
      hook_event_name: "PostToolBatch",
      tool_calls: toolCalls,
    },
    undefined,
    { signal: new AbortController().signal },
  );
}

function rejection(
  id: string,
  error: ValidationInput["error"],
  identity: RejectedToolIdentity,
): DeferredCall {
  return { id, name: VALIDATION_ERROR_TOOL, arguments: { error }, rejection: identity };
}

function drawInvocation(tc: TestCase) {
  const id = tc.draw(integers({ minValue: 0, maxValue: 9999 }), "fixture number");
  const separator = tc.draw(sampledFrom(["-", ".", "_", "é"]), "name separator");
  const n = tc.draw(integers({ minValue: -100, maxValue: 100 }), "numeric value");
  const name = `fixture${separator}${id}`;
  const idFor = (label: string) => `${id}:${label}`;

  return { name, idFor, n, input: { n: String(n) } };
}

const batchRoutes = [
  "bare batch",
  "built-in collision",
  "stale name",
  "unhooked alias",
  "unparseable alias",
] as const;

function routingRows(
  { name, idFor, n, input }: ReturnType<typeof drawInvocation>,
  alias: string,
  builtin: string,
) {
  const declared = { kind: "declared", attemptedToolName: alias } as const;
  return {
    "bare batch": [
      batchCall(idFor("bare"), name, input),
      { id: idFor("bare"), name, arguments: { n } },
    ],
    "built-in collision": [
      batchCall(idFor("builtin"), builtin, input),
      rejection(idFor("builtin"), "unexpected_sdk_tool", {
        kind: "sdk_builtin",
        attemptedToolName: builtin,
      }),
    ],
    "stale name": [
      batchCall(idFor("stale"), `${alias}_old`, input),
      rejection(idFor("stale"), "unexpected_sdk_tool", { kind: "unrecognized" }),
    ],
    "unhooked alias": [
      batchCall(idFor("uncaptured"), alias, input),
      rejection(idFor("uncaptured"), "uncaptured_tool_batch", declared),
    ],
    "unparseable alias": [
      batchCall(idFor("parser"), alias, "incomplete input"),
      rejection(idFor("parser"), "sdk_input_rejected", declared),
    ],
  } satisfies Record<(typeof batchRoutes)[number], [PostToolBatchToolCall, DeferredCall]>;
}

async function checkRouting(tc: TestCase) {
  const fixture = drawInvocation(tc);
  const { name, idFor, n, input } = fixture;
  const builtin = tc.draw(sampledFrom(BUILTIN_TOOL_NAMES), "colliding built-in");
  const reverse = tc.draw(booleans(), "reversed batch");
  const catalog = compileToolCatalog([declaration(name), declaration(builtin)]);
  const entry = catalog[0];
  assert(entry);
  const capture = createDeferredCallCapture(catalog);
  const mapped = { id: idFor("mapped"), toolName: entry.sdkName, input };
  await expect(deliverToolUse(capture.hook, mapped)).resolves.toStrictEqual({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" },
  });
  await deliverToolUse(capture.hook, { id: idFor("bare pre"), toolName: name, input });
  const table = routingRows(fixture, entry.sdkName, builtin);
  const rows = (reverse ? batchRoutes.toReversed() : batchRoutes).map((route) => table[route]);
  tc.note(`pre-hook alias ${entry.sdkName}; conflicting duplicate ID ${mapped.id}`);
  await expect(
    batch(capture.batchHook, [batchCall(mapped.id, builtin, {}), ...rows.map(([call]) => call)]),
  ).resolves.toMatchObject({ continue: false });
  expect(capture.batchStopped).toBe(true);
  expect(capture.calls).toStrictEqual([
    { id: mapped.id, name, arguments: { n } },
    rejection(idFor("bare pre"), "unexpected_sdk_tool", {
      kind: "bare_pi",
      attemptedToolName: name,
    }),
    ...rows.map(([, expected]) => expected),
  ]);
  expect([
    capture.invalidGatewayCalls,
    capture.unexpectedToolCalls,
    capture.uncapturedBatchCalls,
    capture.sdkRejectedCalls,
  ]).toStrictEqual([0, 3, 1, 1]);
}

const schemaKinds = ["supported", "degraded"] as const;
const argumentKinds = ["valid", "coercible", "missing", "out of bounds", "fractional"] as const;
type SchemaKind = (typeof schemaKinds)[number];
type ArgumentKind = (typeof argumentKinds)[number];

function schemaFixture(kind: SchemaKind) {
  const base = declaration(`bounded-${kind}`);
  const upperBound =
    kind === "degraded" ? { allOf: [{ type: "integer", maximum: 9 }] } : { maximum: 9 };
  return compileToolCatalog([
    { ...base, parameters: Type.Object({ n: Type.Integer(upperBound) }) },
  ])[0];
}

async function checkSchema(tc: TestCase, hit: (label: `${SchemaKind}: ${ArgumentKind}`) => void) {
  const schemaKind = tc.draw(sampledFrom(schemaKinds), "advertised schema family");
  const argumentKind = tc.draw(sampledFrom(argumentKinds), "Pi argument shape");
  const n = tc.draw(integers({ minValue: 0, maxValue: 9 }), "integer");
  const inputs = {
    valid: { n },
    coercible: { n: String(n) },
    missing: {},
    "out of bounds": { n: 10 + n },
    fractional: { n: n + 0.5 },
  };
  const accepts = (["valid", "coercible", "fractional"] as const).some(
    (kind) => kind === argumentKind,
  );
  const tool = schemaFixture(schemaKind);
  assert(tool);
  const input = inputs[argumentKind];
  const capture = createDeferredCallCapture([tool]);
  expect(tool.degraded === true).toBe(schemaKind === "degraded");
  expect(tool.schema.safeParse(input).success).toBe(
    schemaKind === "degraded" || argumentKind === "valid",
  );
  await deliverToolUse(capture.hook, { id: "bounded", toolName: tool.sdkName, input });
  expect(capture.calls).toStrictEqual([
    accepts
      ? { id: "bounded", name: tool.declaration.name, arguments: { n } }
      : rejection("bounded", "invalid_tool_input", {
          kind: "declared",
          attemptedToolName: tool.sdkName,
        }),
  ]);
  expect(capture.invalidGatewayCalls).toBe(accepts ? 0 : 1);
  hit(`${schemaKind}: ${argumentKind}`);
}

function fallbackProbe() {
  let invoke: (() => Promise<void>) | undefined;
  const createMcpServer: typeof createSdkMcpServer = (config) => {
    const server = createSdkMcpServer(config);
    const register = server.instance.registerTool.bind(server.instance);
    server.instance.registerTool = (name, options, handler) => {
      invoke = async () => {
        await handler(
          { n: 0 },
          {
            signal: new AbortController().signal,
            requestId: "fixture",
            sendNotification: async () => undefined,
            sendRequest: async () => {
              throw new Error("unexpected request");
            },
          },
        );
      };
      return register(name, options, handler);
    };
    return server;
  };
  return {
    createMcpServer,
    async invoke() {
      assert(invoke);
      return invoke();
    },
  };
}

const loopModes = ["default", "protected", "default fallback", "protected fallback"] as const;
const rejectedShapes = ["invalid bare", "unhooked alias", "unknown name"] as const;
type LoopMode = (typeof loopModes)[number];

function mixedRejection(shape: (typeof rejectedShapes)[number], name: string, n: number) {
  const alias = `mcp__pi__${name}`;
  const table = {
    "invalid bare": [
      batchCall("bad", name, { n: `not-numeric-${n}` }),
      rejection("bad", "invalid_tool_input", { kind: "bare_pi", attemptedToolName: name }),
    ],
    "unhooked alias": [
      batchCall("bad", alias, { n }),
      rejection("bad", "uncaptured_tool_batch", { kind: "declared", attemptedToolName: alias }),
    ],
    "unknown name": [
      batchCall("bad", `${name}-unknown`, { n }),
      rejection("bad", "unexpected_sdk_tool", { kind: "unrecognized" }),
    ],
  } satisfies Record<typeof shape, [PostToolBatchToolCall, DeferredCall]>;
  return table[shape];
}

async function checkRunner(
  tc: TestCase,
  hit: (label: LoopMode | (typeof rejectedShapes)[number]) => void,
) {
  const mode = tc.draw(sampledFrom(loopModes), "tool loop mode");
  const shape = tc.draw(sampledFrom(rejectedShapes), "rejected sibling");
  const value = tc.draw(integers({ minValue: 0, maxValue: 100 }), "numeric value");
  const name = `fixture-${value}`;
  const [bad, refused] = mixedRejection(shape, name, value);
  const input = { n: value };
  const fallback = fallbackProbe();
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: { PATH: "" },
    ...(mode.startsWith("protected") && { validationRecovery: "pi-tool-loop" }),
    createMcpServer: fallback.createMcpServer,
    async *runSdkQuery(params) {
      const pre = installedHook(params);
      const post = params.options?.hooks?.PostToolBatch?.[0]?.hooks?.[0];
      assert(post);
      await deliverToolUse(pre, { id: "mapped", toolName: `mcp__pi__${name}`, input });
      await batch(post, [bad, batchCall("bare", name, input)]);
      if (mode.endsWith("fallback")) {
        await fallback.invoke();
      }
      yield resultMessage({ terminal_reason: "hook_stopped" });
    },
  });
  const events = await drain(run(requestFixture({ tools: [declaration(name)] }), sonnet));
  const projected = events.map((event) =>
    event.type === "failed"
      ? { type: event.type, category: "category" in event.error ? event.error.category : undefined }
      : event,
  );
  const expected =
    mode === "protected"
      ? [
          {
            type: "tool_calls",
            calls: [
              { id: "mapped", name, arguments: input },
              refused,
              { id: "bare", name, arguments: input },
            ],
          },
        ]
      : [{ type: "failed", category: "tool-contract" }];
  expect(projected).toStrictEqual(expected);
  hit(mode);
  hit(shape);
}

const cases = 125;
const timeout = propertyTimeout(5000, cases);

describe("deferred SDK routing properties", () => {
  test(
    "routes a mixed hook batch by exact identity and retains the first capture per ID",
    { timeout },
    async () => {
      await reachRun(propertySettings(cases), [], checkRouting);
    },
  );

  test(
    "preserves Pi input validation and normalization across advertised schema degradation",
    { timeout },
    async () => {
      const reach = schemaKinds.flatMap((schema) =>
        argumentKinds.map((args) => `${schema}: ${args}` as const),
      );
      await reachRun(propertySettings(cases), reach, checkSchema);
    },
  );

  test(
    "fails a mixed rejected batch closed unless validation recovery is protected and no fallback ran",
    { timeout },
    async () => {
      await reachRun(propertySettings(cases), [...loopModes, ...rejectedShapes], checkRunner);
    },
  );
});
