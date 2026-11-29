import process from "node:process";
import { isContextOverflow } from "@earendil-works/pi-ai";
import type { AssistantMessageEvent, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Effect, Result, Schema } from "effect";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { buildAgentRequest } from "../agent-request";
import { createAgentSdkStream } from "../bridge";
import type { CacheDiagnostic } from "../cache-tracker";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import { parseSdkMessage } from "../sdk/messages";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import {
  contextFixture,
  deliverToolUses,
  drain,
  installedHook,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textBlock,
  textDelta,
  unsettled,
} from "./fixtures";
import type { SdkPromptBlock } from "./fixtures";

const PRIVATE = "SYNTHETIC_PRIVATE_SENTINEL";

const context = contextFixture({
  messages: [{ role: "user", content: "offline fixture" }],
  tools: [
    { name: "read", description: "Read fixture", parameters: { type: "object", properties: {} } },
  ],
});

const payload = { promptBlocks: [textBlock("replacement")], cacheBreakpoints: [0] };

function terminalOf(events: ReadonlyArray<AssistantMessageEvent>) {
  const terminal = events.at(-1);
  assert(terminal?.type === "done" || terminal?.type === "error");

  return terminal.type === "done" ? terminal.message : terminal.error;
}

async function turn(
  query: RunSdkQuery,
  options: SimpleStreamOptions = {},
  collaborators: RunnerOptions = {},
) {
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/usr/bin/claude",
    sdkEnvironment: { PATH: "/bin" },
    ...collaborators,
    runSdkQuery: query,
  });

  const events = await drain(createAgentSdkStream({ model: sonnet, context, options, run }));
  expect(events.filter((event) => event.type === "done" || event.type === "error")).toHaveLength(1);

  return terminalOf(events);
}

function messagesQuery(...messages: ReadonlyArray<unknown>): RunSdkQuery {
  return async function* () {
    yield* messages;
  };
}

function serverNames(options: Parameters<RunSdkQuery>[0]["options"]) {
  return Object.keys(requiredOptions(options).mcpServers ?? {});
}

const isPayload = Schema.is(
  Schema.Struct({
    promptBlocks: Schema.Array(
      Schema.Struct({
        text: Schema.String,
        images: Schema.Array(Schema.Struct({ data: Schema.String, mediaType: Schema.String })),
      }),
    ),
    cacheBreakpoints: Schema.Array(Schema.Number),
  }),
);

function requiredOptions(options: Parameters<RunSdkQuery>[0]["options"]) {
  assert(options);

  return options;
}

function sdkErrorDetail(isArray: boolean, detail: string) {
  return isArray ? [detail, 42] : detail;
}

async function rejectPrivate(): Promise<never> {
  throw new Error(PRIVATE);
}

function replacementOf(replace: boolean) {
  return replace ? payload : undefined;
}

function phaseSignal(phase: string): true | undefined {
  return phase === "event" ? true : undefined;
}

function phaseOptions(phase: string, hook: () => Promise<undefined>): SimpleStreamOptions {
  return phase === "payload" ? { onPayload: hook } : { onProviderStreamEvent: hook };
}

function safeError(message: ReturnType<typeof terminalOf>, lines: ReadonlyArray<string>) {
  expect(message.stopReason).toBe("error");
  expect(message.errorMessage?.length).toBeLessThan(180);
  expect(JSON.stringify([message, lines])).not.toContain(PRIVATE);
}

function captureDiagnostics() {
  const lines: Array<string> = [];
  vi.spyOn(process.stderr, "write").mockImplementation((line) => {
    lines.push(String(line));

    return true;
  });

  return lines;
}

describe("public terminal failure privacy", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([["result", false]] as const)(
    "discards arbitrary %s text through parser, real runner and Pi bridge",
    async (field, isArray) => {
      const lines = captureDiagnostics();
      const detail = `${PRIVATE}${"arbitrary private text ".repeat(20_000)}`;

      const sdkResult = resultMessage({
        is_error: true,
        [field]: sdkErrorDetail(isArray, detail),
        terminal_reason: detail,
      });

      const parsed = parseSdkMessage(sdkResult);
      assert(Result.isSuccess(parsed));
      expect(JSON.stringify(parsed)).not.toContain(PRIVATE);
      const message = await turn(messagesQuery(sdkResult));
      safeError(message, lines);
      expect(message.errorMessage).toContain(
        "Claude Code stopped with an error but did not say why.",
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"terminalReason":"unrecognized"');
    },
  );

  test.each([
    [
      { terminal_reason: "tool_deferred_unavailable", is_error: false },
      "back to Pi",
      "tool-contract",
    ],

    [{ subtype: "error_max_turns" }, "turn limit", "provider"],
    [{ subtype: "error_max_budget_usd" }, "budget limit", "provider"],
    [{ subtype: "error_max_structured_output_retries" }, "output limit", "provider"],
  ] as const)(
    "keeps actionable structured result categories: %j",
    async (fields, summary, kind) => {
      const lines = captureDiagnostics();

      const message = await turn(
        messagesQuery(
          resultMessage({ is_error: true, errors: [PRIVATE], result: PRIVATE, ...fields }),
        ),
      );

      safeError(message, lines);
      expect(message.errorMessage).toContain(summary);
      expect(lines[0]).toContain(`"kind":"${kind}"`);
    },
  );

  test.each([
    ["rate_limit", "rate limit", "rate-limit"],
    ["overloaded", "overloaded", "provider"],
    ["invalid_request", "the model or part of the input", "provider"],
    ["max_output_tokens", "output limit", "provider"],
  ])("keeps typed API categories without copying raw details: %s", async (error, summary, kind) => {
    const lines = captureDiagnostics();

    const message = await turn(
      messagesQuery(
        { type: "assistant", error, message: { usage: {} } },
        resultMessage({ is_error: true, errors: [PRIVATE], result: PRIVATE }),
      ),
    );

    safeError(message, lines);
    expect(message.errorMessage).toContain(summary);
    expect(lines[0]).toContain(`"kind":"${kind}"`);
  });

  test.each(["unknown"])(
    "retains terminal overflow recovery despite generic API error %s",
    async (error) => {
      const lines = captureDiagnostics();

      const message = await turn(
        messagesQuery(
          { type: "assistant", error, message: { usage: {} } },
          resultMessage({
            is_error: true,
            terminal_reason: "prompt_too_long",
            errors: [PRIVATE],
            result: PRIVATE,
          }),
        ),
      );

      safeError(message, lines);
      expect(message.errorMessage).toContain("prompt is too long");
      expect(isContextOverflow(message)).toBe(true);
    },
  );

  test.each([
    ["blocking_limit", "usage or billing limit", "usage-limit"],

    ["budget_exhausted", "budget limit", "provider"],
    ["max_turns", "turn limit", "provider"],
    ["structured_output_retry_exhausted", "output limit", "provider"],
    ["aborted_tools", "cancelled", "cancelled"],
    ["image_error", "the model or part of the input", "provider"],
  ])("terminal %s remains authoritative over generic API errors", async (reason, summary, kind) => {
    const lines = captureDiagnostics();

    const messages = await Promise.all(
      ["unknown", "invalid_request"].map(async (error) =>
        turn(
          messagesQuery(
            { type: "assistant", error, message: { usage: {} } },
            resultMessage({ is_error: true, terminal_reason: reason, errors: [PRIVATE] }),
          ),
        ),
      ),
    );

    for (const message of messages) {
      safeError(message, lines);
      expect(message.errorMessage).toContain(summary);
      expect(isContextOverflow(message)).toBe(false);
    }

    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.includes(`"kind":"${kind}"`))).toBe(true);
  });

  test.each(["oauth_org_not_allowed"])(
    "authentication %s still outranks terminal overflow",
    async (error) => {
      const lines = captureDiagnostics();

      const message = await turn(
        messagesQuery(
          { type: "assistant", error, message: { usage: {} } },
          resultMessage({ is_error: true, terminal_reason: "prompt_too_long", errors: [PRIVATE] }),
        ),
      );

      safeError(message, lines);
      expect(message.errorMessage).toContain("sign in");
      expect(isContextOverflow(message)).toBe(false);
      expect(lines[0]).toContain('"kind":"authentication"');
    },
  );

  test("does not copy rejected query signal or raw cause into Pi or diagnostics", async () => {
    const lines = captureDiagnostics();

    const message = await turn(() => {
      throw Object.assign(new Error(PRIVATE), {
        errorClass: "process_killed_by_signal",
        signal: PRIVATE,
      });
    });

    safeError(message, lines);
    expect(message.errorMessage).toContain("unexpected error");
  });

  test("unprotected invalid-tool failures do not copy model-supplied names", async () => {
    const lines = captureDiagnostics();

    const message = await turn(async function* (params) {
      await deliverToolUses(
        installedHook(params),
        Array.from({ length: 4 }, (_, i) => ({
          id: String(i),
          input: { name: PRIVATE, arguments: {} },
        })),
      );
      yield resultMessage();
    });

    safeError(message, lines);
    expect(message.errorMessage).toContain(
      "Claude's tool call could not be passed back to Pi, so it did not run.",
    );
  });
});

describe("public SDK-adapted instrumentation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([false])(
    "honors %s mutation/replacement and tracks the applied prompt and breakpoint",
    async (replace) => {
      const diagnostics: Array<CacheDiagnostic> = [];
      let wire: Array<SdkPromptBlock> = [];

      const message = await turn(
        async function* ({ prompt, options }) {
          const [sdkPrompt] = await drain(sdkPromptFixture(prompt));
          wire = sdkContentRecords(sdkPrompt);
          expect(options).toMatchObject({
            model: "sonnet",
            env: { PATH: "/bin" },
            tools: [],
            settingSources: [],
            persistSession: false,
            systemPrompt: buildAgentRequest(context).systemPrompt,
          });
          expect(serverNames(options)).toStrictEqual(["pi"]);
          yield resultMessage({ usage: { input_tokens: 1 } });
        },
        {
          onPayload: (original) => {
            assert(isPayload(original));
            expect(Object.keys(original)).toStrictEqual(["promptBlocks", "cacheBreakpoints"]);
            Object.assign(original, payload);

            return replacementOf(replace);
          },
        },
        {
          cacheDiagnostics: Effect.runSync(
            createCacheDiagnosticTracker((record) => {
              diagnostics.push(record);
            }),
          ),
        },
      );

      expect(message.stopReason).toBe("stop");
      expect(wire).toStrictEqual([
        { type: "text", text: "replacement", cache_control: { type: "ephemeral" } },
      ]);
      expect(diagnostics[0]).toMatchObject({
        type: "request",
        blocks: 1,
        textCharacters: 11,
        breakpoints: [0],
      });
      expect(JSON.stringify(diagnostics)).not.toContain("replacement");
      expect(diagnostics.map((record) => record.type)).toStrictEqual(["request", "usage"]);
    },
  );

  test.each([
    { ...payload, cacheBreakpoints: [-1] },
    { ...payload, cacheBreakpoints: [1] },
    { ...payload, cacheBreakpoints: [0, 0] },
    { ...payload, promptBlocks: [textBlock("x", [{ data: "x", mediaType: "" }])] },
  ])(
    "rejects invalid/control-plane replacements before starting query: %j",
    async (replacement) => {
      const lines = captureDiagnostics();
      let started = 0;

      const message = await turn(
        (params) => {
          started++;

          return messagesQuery(resultMessage())(params);
        },
        { onPayload: () => replacement },
      );

      safeError(message, lines);
      expect(message.errorMessage).toContain("returned an invalid request");
      expect(started).toBe(0);
      expect(lines[0]).toContain('"errorTag":"SdkInstrumentationError"');
    },
  );

  test("a read-only payload observer preserves unsupported historical image fallback", async () => {
    const historical = contextFixture({
      messages: [
        { role: "user", content: [{ type: "image", data: "fixture", mimeType: "image/bmp" }] },
      ],
      tools: [],
    });

    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/usr/bin/claude",
      sdkEnvironment: { PATH: "/bin" },
      async *runSdkQuery({ prompt }) {
        const [message] = await drain(sdkPromptFixture(prompt));
        expect(JSON.stringify(sdkContentRecords(message))).toContain("image/bmp");
        yield resultMessage();
      },
    });

    const events = await drain(
      createAgentSdkStream({
        model: sonnet,
        context: historical,
        options: { onPayload: () => undefined },
        run,
      }),
    );

    expect(terminalOf(events).stopReason).toBe("stop");
  });

  test("a callback failure after tool capture never releases the deferred call", async () => {
    const lines = captureDiagnostics();

    const message = await turn(
      async function* (params) {
        await deliverToolUses(installedHook(params), [
          { id: "read", input: { name: "read", arguments: {} } },
        ]);
        yield resultMessage({ terminal_reason: "tool_deferred" });
      },
      { onProviderStreamEvent: rejectPrivate },
    );

    safeError(message, lines);
    expect(message.content).toStrictEqual([]);
    expect(message.errorMessage).toContain("watches requests");
  });

  test("observes a malformed parsed SDK event before provider validation", async () => {
    const raw = { type: "result", is_error: PRIVATE };
    const seen: Array<unknown> = [];

    const message = await turn(messagesQuery(raw), {
      onProviderStreamEvent: async (event) => {
        seen.push(event);
      },
    });

    expect(seen).toStrictEqual([raw]);
    expect(message.errorMessage).toContain("Pi could not read (result");
    expect(message.errorMessage).not.toContain(PRIVATE);
  });

  test.each(["payload", "event"])(
    "cancels a pending %s callback promptly, observes late rejection and cleans up",
    async (phase) => {
      const lines = captureDiagnostics();
      const entered = Promise.withResolvers<undefined>();
      const pending = Promise.withResolvers<undefined>();
      const controller = new AbortController();
      let opened = false;
      let closed = false;
      let sdkSignal: AbortSignal | undefined;

      const wait = async () => {
        entered.resolve(undefined);

        return pending.promise;
      };

      const result = turn(
        async function* (params) {
          opened = true;
          sdkSignal = params.options?.abortController?.signal;

          try {
            yield textDelta("not normalized");
            yield resultMessage();
          } finally {
            closed = true;
          }
        },
        {
          signal: controller.signal,
          ...phaseOptions(phase, wait),
        },
      );

      await entered.promise;
      controller.abort(new Error(PRIVATE));
      const message = await result;
      pending.reject(new Error(PRIVATE));
      await Promise.resolve();
      expect(message.stopReason).toBe("aborted");
      expect(message.content).toStrictEqual([]);
      expect(message.errorMessage).not.toContain(PRIVATE);
      expect(JSON.stringify(lines)).not.toContain(PRIVATE);
      expect(opened).toBe(phase === "event");
      expect(closed).toBe(opened);
      expect(sdkSignal?.aborted).toBe(phaseSignal(phase));
    },
  );

  test("abandoning the real runner interrupts an awaited event callback and closes an abnormal iterator", async () => {
    const entered = Promise.withResolvers<undefined>();
    let closed = 0;
    let sdkSignal: AbortSignal | undefined;

    const run = createClaudeAgentSdkRunner({
      claudeExecutable: "/usr/bin/claude",
      sdkEnvironment: { PATH: "/bin" },
      runSdkQuery: (params) => {
        sdkSignal = params.options?.abortController?.signal;

        return {
          [Symbol.asyncIterator]: () => ({
            next: async () => ({ done: false, value: textDelta("pending") }),
            return: async () => {
              closed++;
              throw new Error(PRIVATE);
            },
          }),
        };
      },
    });

    const iterator = run(buildAgentRequest(context), sonnet, {
      onProviderStreamEvent: async () => {
        entered.resolve(undefined);
        await unsettled();
      },
    })[Symbol.asyncIterator]();

    const next = iterator.next();
    await entered.promise;
    await iterator.return?.();
    await next;
    expect(closed).toBe(1);
    expect(sdkSignal?.aborted).toBe(true);
  }, 1000);
});
