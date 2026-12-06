import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  drain,
  installedHook,
  requestFixture,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textDelta,
} from "./fixtures";
import type { SdkPromptBlock } from "./fixtures";

function sdkRunner(runSdkQuery: RunSdkQuery) {
  return createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: { PATH: "" },
    runSdkQuery,
  });
}

function drawPayload(tc: TestCase) {
  const size = tc.draw(integers({ minValue: 2, maxValue: 6 }), "prompt blocks");
  const marker = tc.draw(integers({ minValue: 0, maxValue: 100_000 }), "prompt marker");
  const first = tc.draw(integers({ minValue: 0, maxValue: size - 2 }), "first breakpoint");
  const second = tc.draw(
    integers({ minValue: first + 1, maxValue: size - 1 }),
    "second breakpoint",
  );
  const cacheBreakpoints = tc.draw(sampledFrom([[], [first], [first, second]]), "legal marks");
  const promptBlocks = Array.from({ length: size }, (_, index) => ({
    text: `fixture-${marker}:${index}`,
    images: index % 2 === 0 ? [{ data: "YQ==", mediaType: "image/png" }] : [],
  }));
  return { payload: { promptBlocks, cacheBreakpoints }, first, second };
}

type Payload = ReturnType<typeof drawPayload>["payload"];
const tooManyBlocks = Array.from({ length: 4097 }, () => ({ text: "", images: [] }));
const tooManyImages = Array.from({ length: 101 }, () => ({ data: "YQ==", mediaType: "image/png" }));

type PayloadDraw = ReturnType<typeof drawPayload>;

function payloadHooks({ payload, first, second }: PayloadDraw) {
  return {
    edit: (inspected: unknown) => {
      editPayload(inspected, second);
    },
    replace: () => payload,
    observe: () => undefined,
    descending: () => ({ ...payload, cacheBreakpoints: [second, first] }),
    duplicate: () => ({ ...payload, cacheBreakpoints: [first, first] }),
    negative: () => ({ ...payload, cacheBreakpoints: [-1] }),
    "out of range": () => ({ ...payload, cacheBreakpoints: [payload.promptBlocks.length] }),
    "too many marks": () => ({
      promptBlocks: tooManyBlocks.slice(0, 5),
      cacheBreakpoints: [0, 1, 2, 3, 4],
    }),
    "no blocks": () => ({ promptBlocks: [], cacheBreakpoints: [] }),
    "too many blocks": () => ({ ...payload, promptBlocks: tooManyBlocks }),
    "too many images": () => ({
      ...payload,
      promptBlocks: payload.promptBlocks.map((block) => ({ ...block, images: tooManyImages })),
    }),
    "malformed image": () => ({
      ...payload,
      promptBlocks: payload.promptBlocks.map((block) => ({
        ...block,
        images: [{ data: "YQ==", mediaType: 7 }],
      })),
    }),
    "extra block field": () => ({
      ...payload,
      promptBlocks: payload.promptBlocks.map((block) => ({ ...block, extra: "inert" })),
    }),
    "route field": () => ({ ...payload, systemPrompt: "not a payload field" }),
  };
}

type PayloadMode = keyof ReturnType<typeof payloadHooks>;
const templateHooks = payloadHooks({
  payload: { promptBlocks: [], cacheBreakpoints: [] },
  first: 0,
  second: 1,
});
const payloadModes = Object.keys(templateHooks).filter((key): key is PayloadMode =>
  Object.hasOwn(templateHooks, key),
);

const inspectedPayload = Schema.is(
  Schema.Struct({
    promptBlocks: Schema.Array(Schema.Struct({ images: Schema.Array(Schema.Unknown) })),
    cacheBreakpoints: Schema.Array(Schema.Number),
  }),
);

function editPayload(inspected: unknown, mark: number) {
  assert(inspectedPayload(inspected));
  const image = inspected.promptBlocks[0]?.images[0];
  assert(typeof image === "object" && image !== null);
  Object.assign(image, { data: "Yg==" });
  Object.assign(inspected.cacheBreakpoints, { 0: mark, length: 1 });
}

function expectedWire({ promptBlocks, cacheBreakpoints }: Payload): Array<SdkPromptBlock> {
  return promptBlocks.flatMap(({ text, images }, index) => {
    const blocks: Array<SdkPromptBlock> = [
      { type: "text", text },
      ...images.map(({ data, mediaType }) => ({
        type: "image" as const,
        source: { type: "base64" as const, data, media_type: mediaType },
      })),
    ];
    const tail = blocks.at(-1);
    assert(tail);
    if (cacheBreakpoints.includes(index)) {
      Object.assign(tail, { cache_control: { type: "ephemeral" } });
    }
    return blocks;
  });
}

async function checkPayload(tc: TestCase, hit: (label: PayloadMode) => void) {
  const draw = drawPayload(tc);
  const mode = tc.draw(sampledFrom(payloadModes), "payload hook mode");
  const source = structuredClone(draw.payload);
  source.promptBlocks[0] = { text: "source", images: [{ data: "YQ==", mediaType: "image/png" }] };
  const snapshot = structuredClone(source);
  const observed: Array<{ wire: Array<SdkPromptBlock>; systemPrompt: string | undefined }> = [];
  const run = sdkRunner(async function* ({ prompt, options }) {
    const [message] = await drain(sdkPromptFixture(prompt));
    observed.push({
      wire: sdkContentRecords(message),
      systemPrompt: typeof options?.systemPrompt === "string" ? options.systemPrompt : undefined,
    });
    yield resultMessage();
  });
  const onPayload = payloadHooks(draw)[mode];
  const request = requestFixture(source);
  const events = await drain(run(request, sonnet, { onPayload }));
  expect(source).toStrictEqual(snapshot);
  checkPayloadOutcome(mode, draw, snapshot, observed, request.systemPrompt, events);
  hit(mode);
}

function checkPayloadOutcome(
  mode: PayloadMode,
  draw: ReturnType<typeof drawPayload>,
  source: Payload,
  observed: ReadonlyArray<unknown>,
  systemPrompt: string,
  events: ReadonlyArray<unknown>,
) {
  if (mode === "edit" || mode === "observe" || mode === "replace") {
    const image = source.promptBlocks[0]?.images[0];
    assert(image);
    if (mode === "edit") {
      image.data = "Yg==";
      source.cacheBreakpoints = [draw.second];
    }
    expect(events).toStrictEqual([{ type: "done", reason: "stop" }]);
    expect(observed).toStrictEqual([
      { wire: expectedWire(mode === "replace" ? draw.payload : source), systemPrompt },
    ]);
    return;
  }
  expect(observed).toStrictEqual([]);
  expect(events).toMatchObject([
    { type: "failed", error: { _tag: "SdkInstrumentationError", operation: "replacement" } },
  ]);
}

const targets = ["payload", "ignored", "delta", "malformed", "terminal"] as const;
const actions = ["release", "fail", "abort"] as const;
type Target = (typeof targets)[number];
type Action = (typeof actions)[number];

function drawSchedule(tc: TestCase) {
  const target = tc.draw(sampledFrom(targets), "callback target");
  const action = tc.draw(sampledFrom(actions), "callback resolution");
  const prefixCount = tc.draw(integers({ minValue: 0, maxValue: 4 }), "frames before target");
  const id = `tool-${tc.draw(integers({ minValue: 0, maxValue: 999 }), "captured ID")}`;
  const terminal = resultMessage({ terminal_reason: "tool_deferred" });
  const frames = {
    ignored: { type: "system", subtype: "init" },
    delta: textDelta("target"),
    malformed: { type: "result", is_error: "not a boolean" },
    terminal,
    payload: undefined,
  };
  const prefix = Array.from({ length: prefixCount }, (_, index) => textDelta(`prefix-${index}`));
  const expected = target === "payload" ? [] : [...prefix, frames[target]];
  return {
    target,
    action,
    id,
    terminal,
    expected,
    frames: [...expected, terminal, textDelta("past terminal")],
  };
}

type Schedule = ReturnType<typeof drawSchedule>;

function controlledTurn({ target, action, id, expected, frames }: Schedule) {
  const entered = Promise.withResolvers<undefined>();
  const pending = Promise.withResolvers<undefined>();
  const controller = new AbortController();
  const ledger = {
    seen: [] as Array<unknown>,
    reads: 0,
    closed: 0,
    opened: 0,
    responses: 0,
    sdkSignal: undefined as AbortSignal | undefined,
  };
  const pause = async () => {
    entered.resolve(undefined);
    await pending.promise;
  };
  const hooks: SimpleStreamOptions = {
    signal: controller.signal,
    onPayload: target === "payload" ? pause : () => undefined,
    async onProviderStreamEvent(event) {
      ledger.seen.push(event);
      if (target !== "payload" && ledger.seen.length === expected.length) {
        await pause();
      }
    },
    onResponse() {
      ledger.responses++;
    },
  };
  const run = sdkRunner(async function* (params) {
    ledger.opened++;
    ledger.sdkSignal = params.options?.abortController?.signal;
    try {
      await deliverToolUse(installedHook(params), { id, input: { path: "fixture" } });
      for (const frame of frames) {
        ledger.reads++;
        yield frame;
      }
    } finally {
      ledger.closed++;
    }
  });
  const events = drain(run(requestFixture(), sonnet, hooks));
  const resume = {
    release: () => {
      pending.resolve(undefined);
    },
    fail: () => {
      pending.reject(new Error("SYNTHETIC_CALLBACK_FAILURE"));
    },
    abort: () => {
      controller.abort();
    },
  }[action];
  return { entered, events, ledger, pending, resume, controller };
}

function expectedTerminal({ action, target, id }: Schedule) {
  if (action === "abort") {
    return {
      type: "failed",
      error: {
        _tag: "SdkQueryError",
        reason: { _tag: "Cancelled" },
        operation: target === "payload" ? "start" : "iterate",
      },
    };
  }
  if (action === "fail") {
    return {
      type: "failed",
      error: {
        _tag: "SdkInstrumentationError",
        operation: target === "payload" ? "payload" : "event",
      },
    };
  }
  return target === "malformed"
    ? { type: "failed", error: { _tag: "SdkProtocolError", messageType: "result" } }
    : { type: "tool_calls", calls: [{ id, name: "read", arguments: { path: "fixture" } }] };
}

async function checkSchedule(tc: TestCase, hit: (label: `${Target}: ${Action}`) => void) {
  const schedule = drawSchedule(tc);
  const { action, target, expected, terminal } = schedule;
  const { entered, events, ledger, pending, resume, controller } = controlledTurn(schedule);
  try {
    const reachedCallback = await Promise.race([
      entered.promise.then(() => true),
      events.then(() => false),
    ]);
    expect(reachedCallback).toBe(true);
    expect(ledger.seen).toStrictEqual(expected);
    expect(ledger.reads).toBe(expected.length);
    expect(ledger.closed).toBe(0);
    resume();
    const actual = await events;
    const wanted = expectedTerminal(schedule);
    expect(actual.at(-1)).toMatchObject(wanted);
    expect(actual.filter((event) => event.type === "tool_calls")).toHaveLength(
      Number(wanted.type === "tool_calls"),
    );
    expect(JSON.stringify(actual)).not.toContain("SYNTHETIC_CALLBACK_FAILURE");
    const continueToResult =
      action === "release" && target !== "terminal" && target !== "malformed";
    expect(ledger.seen).toStrictEqual(continueToResult ? [...expected, terminal] : expected);
    expect(ledger.reads).toBe(ledger.seen.length);
    expect(ledger.opened).toBe(Number(target !== "payload" || action === "release"));
    expect(ledger.closed).toBe(ledger.opened);
    expect(ledger.sdkSignal?.aborted).toBe(ledger.opened ? true : undefined);
    expect(ledger.responses).toBe(0);
    hit(`${target}: ${action}`);
  } finally {
    controller.abort();
    pending.resolve(undefined);
    await events;
  }
}

const cases = 200;
const timeout = propertyTimeout(5000, cases);

describe("SDK instrumentation properties", () => {
  test("admits only legal payload edits before the SDK query opens", { timeout }, async () => {
    await reachRun(propertySettings(cases), payloadModes, checkPayload);
  });

  test(
    "awaits SDK event observers in order before validation, and closes on failure or abort",
    { timeout },
    async () => {
      const reach = targets.flatMap((target) =>
        actions.map((action) => `${target}: ${action}` as const),
      );
      await reachRun(propertySettings(cases), reach, checkSchedule);
    },
  );
});
