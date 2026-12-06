import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runAgentLoop } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentTool, StreamFn } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Effect, Option } from "effect";
import type { Schema } from "effect";
import { Type } from "typebox";
import { z } from "zod";
import { createAgentSdkStream } from "../bridge";
import type { AgentSdkRun } from "../bridge";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import {
  blockValidationRecovery,
  decodeValidationInput,
  VALIDATION_ERROR_TOOL,
  validationRecoveryTool,
} from "../validation-recovery";
import { testClaudeExecutable } from "./claude-cli";
import { modelFixture } from "./fixtures";
import { offlineEnvironment, summarizeResult } from "./offline-sdk-observations";
import { startOfflineTransport } from "./offline-sdk-transport";

export const offlineContractPath = import.meta.filename;

export const scenarioSchema = z.enum([
  "siblings",
  "bare",
  "schema",
  "malformed",
  "cancelled",
  "invalid-terminal",
]);

const recoverySchema = z.strictObject({
  kind: z.literal("recovery"),
  suffix: z.string().regex(/^[a-z0-9]{1,16}$/u),
  split: z.number().int().min(1).max(32),
});

const planSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("siblings"), count: z.number().int().min(2).max(4) }),
  recoverySchema,
]);

function readPlan() {
  const encoded = z.string().max(4096).parse(process.env.PI_SDK_OFFLINE_PLAN);
  const raw: unknown = JSON.parse(encoded);

  return typeof raw === "string"
    ? { kind: scenarioSchema.parse(raw), count: 2 }
    : planSchema.parse(raw);
}

export type OfflineInput = z.infer<typeof scenarioSchema> | z.infer<typeof planSchema>;

type Scenario = z.infer<typeof scenarioSchema>;

type RecoveryPlan = z.infer<typeof recoverySchema>;

type QueryProof = {
  readonly seen: Set<string>;
  readonly results: Array<ReturnType<typeof summarizeResult>>;
  pre: number;
  batch: number;
  unhooked: number;
  errorResults: number;
  parseErrors: number;
  stopped: boolean;
};

type Proof = {
  readonly scenario: Scenario;
  readonly siblingCount: number;
  readonly recovery: RecoveryPlan | undefined;
  readonly turns: Array<QueryProof>;
  readonly diagnostics: Array<number | undefined>;
  injections: number;
  readonly session: SessionManager;
  readonly controller: AbortController;
  readonly executions: Array<string>;
  readonly terminals: Array<number>;
  readonly released: Array<Array<string>>;
  requests: number;
  queries: number;
  preHooks: number;
  batches: number;
  fallbackCalls: number;
  reservedExecutions: number;
  durableBeforeCorrection: boolean;
};

type StreamEventFields = {
  readonly index?: number;
  readonly message?: Schema.JsonObject;
  readonly content_block?: Schema.JsonObject;
  readonly delta?: Schema.JsonObject;
  readonly usage?: Schema.JsonObject;
};

type Emit = (type: string, data: StreamEventFields) => void;

function isMessage(message: AgentMessage): message is Message {
  return ["system", "user", "assistant", "toolResult"].includes(message.role);
}

function persisted(session: SessionManager): Array<Message> {
  const file = session.getSessionFile();
  assert(file !== undefined);

  return SessionManager.open(file)
    .getEntries()
    .flatMap((entry) =>
      entry.type === "message" && isMessage(entry.message) ? [entry.message] : [],
    );
}

function recovering(scenario: Scenario): boolean {
  return scenario === "schema" || scenario === "malformed";
}

function assertAdvertised(body: unknown): void {
  const payload = z
    .object({
      tools: z.array(
        z
          .object({
            name: z.string(),
            input_schema: z
              .object({
                type: z.literal("object"),
                properties: z.record(z.string(), z.unknown()),
                required: z.array(z.string()).optional(),
              })
              .loose(),
            defer_loading: z.boolean().optional(),
          })
          .loose(),
      ),
    })
    .loose()
    .parse(body);

  const advertised = payload.tools.find((tool) => tool.name === "mcp__pi__probe");
  assert(advertised !== undefined);
  assert.deepEqual(advertised.input_schema.properties.value, { type: "string" });
  assert.deepEqual(advertised.input_schema.required, ["value"]);
  assert.notEqual(advertised.defer_loading, true);
  assert(payload.tools.every((tool) => tool.name !== `mcp__pi__${VALIDATION_ERROR_TOOL}`));
}

function correction(proof: Proof): string {
  return proof.recovery === undefined ? "corrected" : `corrected-${proof.recovery.suffix}`;
}

function expectedMarker(proof: Proof): string {
  return proof.recovery === undefined ? "OFFLINE_OK" : `OFFLINE_OK_${proof.recovery.suffix}`;
}

function fixtureInput(proof: Proof, index: number): string {
  if (proof.requests === 1 && proof.scenario === "malformed") {
    return `{"value":INVALID_JSON_${proof.recovery?.suffix ?? "fixture"}}`;
  }

  if (proof.requests === 1 && proof.scenario === "schema" && proof.recovery === undefined) {
    return "{}";
  }

  return JSON.stringify({
    value: recovering(proof.scenario) ? correction(proof) : `sibling-${index}`,
  });
}

function emitCalls(emit: Emit, proof: Proof): void {
  const count = proof.scenario === "siblings" ? proof.siblingCount : 1;

  for (let index = 0; index < count; index += 1) {
    emit("content_block_start", {
      index,
      content_block: {
        type: "tool_use",
        id: `call-${proof.requests}-${index}`,
        name: proof.scenario === "bare" ? "probe" : "mcp__pi__probe",
        input: {},
      },
    });
    const input = fixtureInput(proof, index);
    const split = Math.min(proof.recovery?.split ?? input.length, input.length - 1);

    for (const partial of [input.slice(0, split), input.slice(split)]) {
      emit("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: partial },
      });
    }
    emit("content_block_stop", { index });
  }
}

function emitResponse(emit: Emit, proof: Proof): void {
  emit("message_start", {
    message: {
      id: `offline-${proof.requests}`,
      type: "message",
      role: "assistant",
      model: "claude-haiku-4-5-20251001",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 0 },
    },
  });
  const callTurn = proof.requests === 1 || (recovering(proof.scenario) && proof.requests === 2);

  if (callTurn) {
    emitCalls(emit, proof);
  } else {
    emit("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    emit("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: expectedMarker(proof) },
    });
    emit("content_block_stop", { index: 0 });
  }

  let stopReason = callTurn ? "tool_use" : "end_turn";

  if (proof.scenario === "invalid-terminal") {
    stopReason = "max_tokens";
  }

  emit("message_delta", {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  emit("message_stop", {});
}

function observeHooks(params: Parameters<RunSdkQuery>[0], proof: Proof, turn: QueryProof) {
  const pre = params.options?.hooks?.PreToolUse?.[0]?.hooks?.[0];
  const batch = params.options?.hooks?.PostToolBatch?.[0]?.hooks?.[0];
  assert(pre && batch);

  return {
    PreToolUse: [
      {
        ...params.options?.hooks?.PreToolUse?.[0],
        hooks: [
          async (...[input, id, options]: Parameters<typeof pre>) => {
            proof.preHooks += 1;
            turn.pre += 1;

            if (input.hook_event_name === "PreToolUse") {
              turn.seen.add(input.tool_use_id);

              if (
                proof.recovery &&
                proof.scenario === "schema" &&
                proof.queries === 1 &&
                input.tool_name === "mcp__pi__probe" &&
                proof.injections === 0
              ) {
                const args = z.object({ value: z.string() }).safeParse(input.tool_input);

                if (args.data?.value === correction(proof)) {
                  proof.injections += 1;
                  return pre({ ...input, tool_input: {} }, id, options);
                }
              }
            }

            return pre(input, id, options);
          },
        ],
      },
    ],
    PostToolBatch: [
      {
        ...params.options?.hooks?.PostToolBatch?.[0],
        hooks: [
          async (...[input, id, options]: Parameters<typeof batch>) => {
            proof.batches += 1;
            turn.batch += 1;

            if (input.hook_event_name === "PostToolBatch") {
              turn.unhooked += input.tool_calls.filter(
                (call) => !turn.seen.has(call.tool_use_id),
              ).length;
            }

            const output = await batch(input, id, options);
            turn.stopped ||= "continue" in output && !output.continue;

            return output;
          },
        ],
      },
    ],
  };
}

function terminalFixture(message: SDKMessage, proof: Proof) {
  if (message.type !== "result") {
    return message;
  }

  if (proof.scenario === "cancelled") {
    proof.controller.abort();
  }

  if (proof.scenario === "invalid-terminal") {
    const invalid = { ...message, stop_reason: "max_tokens", terminal_reason: "completed" };

    return invalid;
  }

  return message;
}

function durablePair(history: ReadonlyArray<Message>, name: string, isError: boolean): boolean {
  return history.some(
    (message, index) =>
      message.role === "assistant" &&
      message.content.some(
        (call) =>
          call.type === "toolCall" &&
          call.name === name &&
          history
            .slice(index + 1)
            .some(
              (result) =>
                result.role === "toolResult" &&
                result.toolCallId === call.id &&
                result.toolName === name &&
                result.isError === isError,
            ),
      ),
  );
}

function observeSdkMessage(message: SDKMessage, turn: QueryProof): void {
  if (message.type === "result") {
    turn.results.push(summarizeResult(message));
  }

  if (message.type === "user" && Array.isArray(message.message.content)) {
    for (const block of message.message.content) {
      if (block.type === "tool_result" && block.is_error === true) {
        turn.errorResults += 1;
        if (/JSON.*pars|pars.*JSON|invalid JSON/iu.test(JSON.stringify(block.content))) {
          turn.parseErrors += 1;
        }
      }
    }
  }
}

function observedQuery(proof: Proof): RunSdkQuery {
  return async function* (params) {
    proof.queries += 1;
    assert(proof.queries <= 3);

    if (recovering(proof.scenario) && proof.queries === 2) {
      proof.durableBeforeCorrection =
        proof.executions.length === 0 &&
        durablePair(persisted(proof.session), VALIDATION_ERROR_TOOL, true);
    }

    const turn: QueryProof = {
      seen: new Set(),
      results: [],
      pre: 0,
      batch: 0,
      unhooked: 0,
      errorResults: 0,
      parseErrors: 0,
      stopped: false,
    };
    proof.turns.push(turn);

    for await (const message of query({
      ...params,
      options: { ...params.options, hooks: observeHooks(params, proof, turn) },
    })) {
      observeSdkMessage(message, turn);
      yield terminalFixture(message, proof);
    }
  };
}

function toolsFor(proof: Proof): Array<AgentTool> {
  return [
    {
      name: "probe",
      label: "Pure probe",
      description: "Pure contract fixture",
      parameters: Type.Object({ value: Type.String() }),
      async execute(_id, input) {
        proof.executions.push(z.object({ value: z.string() }).parse(input).value);

        return { content: [{ type: "text", text: "OFFLINE_OK" }], details: undefined };
      },
    },
    {
      ...validationRecoveryTool,
      async execute() {
        proof.reservedExecutions += 1;
        throw new Error("reserved executor must never run");
      },
    },
  ];
}

function observedStream(proof: Proof, run: AgentSdkRun): StreamFn {
  return (model, context, options) => {
    const index = proof.terminals.length;
    proof.terminals.push(0);
    proof.released.push([]);
    const stream = createAgentSdkStream({ model, context, options, run });
    const iterator = stream[Symbol.asyncIterator].bind(stream);
    stream[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: iterator }) {
        if (event.type === "done" || event.type === "error") {
          proof.terminals[index] = (proof.terminals[index] ?? 0) + 1;
          const message = event.type === "done" ? event.message : event.error;
          proof.released[index] = message.content.flatMap((content) =>
            content.type === "toolCall" ? [content.name] : [],
          );
        }

        yield event;
      }
    };

    return stream;
  };
}

function assertRecovery(proof: Proof): void {
  assert.deepEqual(proof.executions, [correction(proof)]);
  assert(proof.durableBeforeCorrection);
  assert.deepEqual(proof.released[0], [VALIDATION_ERROR_TOOL]);

  const firstError = persisted(proof.session).find(
    (message) =>
      message.role === "assistant" &&
      message.content.some(
        (content) => content.type === "toolCall" && content.name === VALIDATION_ERROR_TOOL,
      ),
  );

  assert(firstError?.role === "assistant");
  const call = firstError.content.find((content) => content.type === "toolCall");
  assert(call?.type === "toolCall");
  assert.equal(
    call.arguments.error,
    proof.scenario === "malformed" ? "sdk_input_rejected" : "invalid_tool_input",
  );
  assert.equal(proof.requests, 3);
}

function assertProof(proof: Proof): void {
  assert(proof.terminals.length > 0 && proof.terminals.every((count) => count === 1));
  assert.equal(proof.fallbackCalls, 0);
  assert.equal(proof.reservedExecutions, 0);

  if (proof.scenario === "siblings") {
    const indexes = Array.from({ length: proof.siblingCount }, (_, index) => index);
    assert.deepEqual(
      proof.executions.toSorted(),
      indexes.map((index) => `sibling-${index}`),
    );
    assert.equal(proof.preHooks, proof.siblingCount);
    assert.deepEqual(
      proof.released[0],
      indexes.map(() => "probe"),
    );
    assert.equal(proof.requests, 2);
  } else if (proof.scenario === "bare") {
    assert.deepEqual(proof.executions, ["sibling-0"]);
    assert.deepEqual([proof.preHooks, proof.batches], [0, 1]);
    assert.deepEqual(proof.released[0], ["probe"]);
    assert.equal(proof.requests, 2);
  } else if (recovering(proof.scenario)) {
    assertRecovery(proof);
  } else {
    assert.deepEqual(proof.executions, []);
    assert.deepEqual(proof.released[0], []);
    assert.equal(proof.requests, 1);
  }
}

function persistEvent(session: SessionManager, event: AgentEvent): void {
  if (event.type === "message_end" && isMessage(event.message)) {
    session.appendMessage(event.message);
  }
}

function createProof(
  home: string,
  scenario: Scenario,
  siblingCount: number,
  recovery?: RecoveryPlan,
): Proof {
  return {
    scenario,
    siblingCount,
    recovery,
    turns: [],
    diagnostics: [],
    injections: 0,
    session: SessionManager.create(home, home),
    controller: new AbortController(),
    executions: [],
    terminals: [],
    released: [],
    requests: 0,
    queries: 0,
    preHooks: 0,
    batches: 0,
    fallbackCalls: 0,
    reservedExecutions: 0,
    durableBeforeCorrection: false,
  };
}

async function runScenario(proof: Proof) {
  const transport = await startOfflineTransport(
    () => proof.queries,
    (body, response) => {
      assertAdvertised(body);
      proof.requests += 1;
      response.writeHead(200, { "content-type": "text/event-stream" });
      emitResponse((type, data) => {
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      }, proof);
      response.end();
    },
  );

  const run = createClaudeAgentSdkRunner({
    claudeExecutable: testClaudeExecutable(),
    validationRecovery: "pi-tool-loop",
    runSdkQuery: observedQuery(proof),
    cacheDiagnostics: Effect.runSync(
      createCacheDiagnosticTracker((record) => {
        if (record.type === "query" || record.type === "usage") {
          proof.fallbackCalls += record.query?.fallbackCalls ?? 0;
          proof.diagnostics.push(record.query?.modelRequests);
        }
      }),
    ),
    sdkEnvironment: {
      ...offlineEnvironment(transport.baseUrl),
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });

  const timer = setTimeout(() => {
    proof.controller.abort();
  }, 30_000);

  try {
    const messages = await runAgentLoop(
      [{ role: "user", content: "Offline fixture", timestamp: 0 }],
      { messages: [], tools: toolsFor(proof) },
      {
        model: modelFixture({ id: "claude-4.5-haiku", reasoning: false }),
        convertToLlm: (history) => history.filter((message) => isMessage(message)),
        beforeToolCall: async ({ toolCall, args }) =>
          blockValidationRecovery(
            toolCall.name,
            Option.getOrUndefined(decodeValidationInput(args)),
          ),
      },
      (event) => {
        persistEvent(proof.session, event);
      },
      proof.controller.signal,
      observedStream(proof, run),
    );
    if (proof.recovery === undefined) {
      assertProof(proof);
      const { count, attempts } = transport.report();
      assert.equal(count, proof.requests);
      assert(attempts.every((attempt) => attempt.outcome === "accepted"));
    }

    return scenarioReport(proof, transport.report(), messages);
  } finally {
    clearTimeout(timer);
    proof.controller.abort();
    await transport.close();
  }
}

function scenarioReport(
  proof: Proof,
  ledger: Awaited<ReturnType<typeof startOfflineTransport>> extends { report: () => infer R }
    ? R
    : never,
  messages: ReadonlyArray<AgentMessage>,
) {
  const final = messages.at(-1);
  const history = proof.recovery === undefined ? [] : persisted(proof.session);

  return {
    scenario: proof.scenario,
    ledger,
    requests: proof.requests,
    queries: proof.queries,
    preHooks: proof.preHooks,
    batches: proof.batches,
    terminals: proof.terminals,
    executions: proof.executions.length,
    corrected: proof.executions.length === 1 && proof.executions[0] === correction(proof),
    durableBeforeCorrection: proof.durableBeforeCorrection,
    durableCorrection: durablePair(history, "probe", false),
    fallbackCalls: proof.fallbackCalls,
    reservedExecutions: proof.reservedExecutions,
    injections: proof.injections,
    diagnostics: proof.diagnostics,
    turns: proof.turns.map(({ seen: _seen, ...turn }) => turn),
    finalClean:
      final?.role === "assistant" &&
      final.stopReason === "stop" &&
      final.content.some((block) => block.type === "text" && block.text === expectedMarker(proof)),
  };
}

async function runContract(): Promise<void> {
  const home = z.string().includes("pi-sdk-contract-").parse(process.env.HOME);
  const plan = readPlan();

  if (plan.kind === "recovery") {
    const schemaHome = await mkdtemp(join(home, "schema-"));
    const malformedHome = await mkdtemp(join(home, "malformed-"));
    const schema = await runScenario(createProof(schemaHome, "schema", 1, plan));
    const malformed = await runScenario(createProof(malformedHome, "malformed", 1, plan));
    process.stdout.write(JSON.stringify({ schema, malformed }));
  } else {
    process.stdout.write(
      JSON.stringify(await runScenario(createProof(home, plan.kind, plan.count))),
    );
  }
}

if (process.env.PI_SDK_OFFLINE_CHILD === "1") {
  try {
    await runContract();
  } catch {
    process.exitCode = 1;
  }
}
