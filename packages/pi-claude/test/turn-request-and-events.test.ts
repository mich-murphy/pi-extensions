import type {
  CacheRetention,
  SimpleStreamOptions,
  AssistantMessageEvent,
  AssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { Type } from "typebox";
import { describe, expect, test, assert, vi } from "vitest";
import { buildAgentRequest } from "../agent-request";
import type { BridgeEvent, TokenUsage } from "../bridge";
import { SdkResultError } from "../sdk/errors";
import { instrumentRequest } from "../sdk/instrumentation";
import { buildPromptStream } from "../sdk/prompt-stream";
import {
  drain,
  requestFixture,
  resultMessage,
  sdkContentRecords,
  sdkPromptFixture,
  sonnet,
  textBlock,
  transcriptFixture,
  contextFixture,
  textDelta,
} from "./fixtures";
import type { MessageFixture } from "./fixtures";
import { capturedParameters, failureOf } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import { withWorkspace } from "./support/workspace";
import { sdkRunner, captureRead, expectPiEvents, piTurn } from "./turn-fixture";

const png = { type: "image", mimeType: "image/png", data: "cG5n" } as const;
const bmp = { type: "image", mimeType: "image/bmp", data: "YnVyaWVkLWJtcA==" } as const;
const short = { type: "ephemeral" } as const;
const long = { type: "ephemeral", ttl: "1h" } as const;
const pngWire = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: "cG5n" },
};
const bmpNote = {
  type: "text",
  text: '[Image data omitted from transcript: unsupported mime type "image/bmp"]',
};
const closeWire = { type: "text", text: "Continue from the final conversation entry above." };
const reply = {
  role: "assistant",
  content: [{ type: "text", text: "Checked" }],
} satisfies MessageFixture;

function users(count: number): Array<MessageFixture> {
  return Array.from({ length: count }, (_, index) => ({
    role: "user",
    content: `Request ${index + 1}`,
  }));
}

function screenshot(...content: Array<typeof png | typeof bmp>): MessageFixture {
  return { role: "user", content };
}

function cacheRequest(messages: ReadonlyArray<MessageFixture>) {
  return buildAgentRequest(transcriptFixture(messages));
}

async function wireFor(request: ReturnType<typeof cacheRequest>) {
  const [frame] = await drain(buildPromptStream(request.promptBlocks, request.cacheBreakpoints));
  return sdkContentRecords(frame);
}

function wireMarks(wire: ReturnType<typeof sdkContentRecords>) {
  return wire
    .map(({ cache_control }, index) => [index, cache_control])
    .filter(([, mark]) => mark !== undefined);
}

function requestOptions(
  cacheRetention: CacheRetention | undefined,
  requestEnv: string | undefined,
): SimpleStreamOptions {
  return {
    ...(cacheRetention === undefined ? null : { cacheRetention }),
    ...(requestEnv === undefined ? null : { env: { PI_CACHE_RETENTION: requestEnv } }),
  };
}

describe("SDK prompt wire and cache", () => {
  test.each([
    ["19 text blocks", users(1), 17, { role: "user", content: "Newest" }, [0, 1, 20], [0, 1, 20]],
    ["20 text blocks", users(1), 18, { role: "user", content: "Newest" }, [0, 1, 21], [0, 1, 21]],
    [
      "21 text blocks",
      users(1),
      19,
      { role: "user", content: "Newest" },
      [0, 1, 2, 22],
      [0, 1, 2, 22],
    ],
    ["20 wire blocks ending in PNG", users(1), 17, screenshot(png), [0, 1, 20], [0, 1, 21]],
    ["21 wire blocks ending in PNG", users(1), 18, screenshot(png), [0, 1, 2, 21], [0, 1, 2, 22]],
    [
      "20 wire blocks ending in a BMP omission",
      users(1),
      17,
      screenshot(bmp),
      [0, 1, 20],
      [0, 1, 21],
    ],
    [
      "21 wire blocks ending in a BMP omission",
      users(1),
      18,
      screenshot(bmp),
      [0, 1, 2, 21],
      [0, 1, 2, 22],
    ],
    [
      "20 wire blocks after an anchor ending in PNG",
      [screenshot(png)],
      18,
      { role: "user", content: "Newest" },
      [0, 1, 21],
      [0, 2, 22],
    ],
    [
      "no eligible whole entry before a wide newest entry",
      users(1),
      1,
      screenshot(...Array.from({ length: 20 }, () => png)),
      [0, 1, 4],
      [0, 1, 24],
    ],
  ] satisfies ReadonlyArray<
    [string, Array<MessageFixture>, number, MessageFixture, Array<number>, Array<number>]
  >)(
    "places cache marks on exact entry tails with %s",
    async (_label, anchor, middle, newest, expectedEntries, expectedWire) => {
      const request = cacheRequest([...anchor, reply, ...users(middle), newest]);
      expect(request.cacheBreakpoints).toStrictEqual(expectedEntries);
      const wire = await wireFor(request);
      expect(wireMarks(wire)).toStrictEqual(expectedWire.map((index) => [index, short]));
      expect(wire.at(-1)).toStrictEqual(closeWire);
    },
  );

  test("counts the attachments in a grouped result and marks its last wire block", async () => {
    const results: Array<MessageFixture> = Array.from({ length: 25 }, (_, i) => ({
      role: "toolResult",
      toolCallId: `c${i}`,
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: `Result ${i}` }],
    }));
    const pictures: Array<MessageFixture> = [
      { role: "toolResult", toolCallId: "c0", toolName: "read", isError: false, content: [png] },
      ...results.slice(1, -1),
      { role: "toolResult", toolCallId: "c24", toolName: "read", isError: false, content: [bmp] },
    ];
    const base = [...users(1), reply];
    const tail = [...users(18), reply, ...users(1)];
    const plain = cacheRequest([...base, ...results, ...tail]);
    const illustrated = cacheRequest([...base, ...pictures, ...tail]);
    expect(plain.promptBlocks).toHaveLength(25);
    expect(plain.cacheBreakpoints).toStrictEqual([0, 1, 21, 23]);
    expect(illustrated.promptBlocks).toHaveLength(25);
    expect(illustrated.cacheBreakpoints).toStrictEqual([0, 3, 21, 23]);
    const wire = await wireFor(illustrated);
    expect(wire).toHaveLength(27);
    expect(wire[4]).toStrictEqual(pngWire);
    expect(wire[5]).toStrictEqual({ ...bmpNote, cache_control: short });
    expect(wireMarks(wire)).toStrictEqual([0, 5, 23, 25].map((index) => [index, short]));
    expect(wire.at(-1)).toStrictEqual(closeWire);
  });

  test("gives the last cache slot to the newest wide gap before an older one", () => {
    const request = cacheRequest([...users(21), reply, ...users(20)]);
    expect(request.promptBlocks).toHaveLength(44);
    expect(request.cacheBreakpoints).toStrictEqual([0, 21, 22, 42]);
  });

  test("splits a long assistant-free history newest first and caps it at four marks", () => {
    const request = cacheRequest(users(62));
    expect(request.promptBlocks).toHaveLength(64);
    expect(request.cacheBreakpoints).toStrictEqual([0, 22, 42, 62]);
  });

  test("flattens prompt entries into one user frame and marks only the tail of each selected entry", async () => {
    const frames = await drain(
      buildPromptStream(
        [
          textBlock("Preamble"),
          textBlock("A screenshot and a bitmap", [
            { data: "cG5n", mediaType: "image/png" },
            { data: "YnVyaWVkLWJtcA==", mediaType: "image/bmp" },
          ]),
          textBlock("", [
            { data: "b21pdC11cHBlcg==", mediaType: "image/PNG" },
            { data: "Z2lm", mediaType: "image/gif" },
          ]),
          textBlock("Unmarked pair", [
            { data: "anBlZw==", mediaType: "image/jpeg" },
            { data: "d2VicA==", mediaType: "image/webp" },
          ]),
          textBlock("Continue from the final conversation entry above."),
        ],
        [0, 1, 2],
        "1h",
      ),
    );
    expect(frames).toStrictEqual([
      {
        type: "user",
        session_id: "",
        parent_tool_use_id: null,
        message: {
          role: "user",
          content: [
            { type: "text", text: "Preamble", cache_control: long },
            { type: "text", text: "A screenshot and a bitmap" },
            pngWire,
            { ...bmpNote, cache_control: long },
            { type: "text", text: "" },
            {
              type: "text",
              text: '[Image data omitted from transcript: unsupported mime type "image/PNG"]',
            },
            {
              type: "image",
              source: { type: "base64", media_type: "image/gif", data: "Z2lm" },
              cache_control: long,
            },
            { type: "text", text: "Unmarked pair" },
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: "anBlZw==" },
            },
            {
              type: "image",
              source: { type: "base64", media_type: "image/webp", data: "d2VicA==" },
            },
            closeWire,
          ],
        },
      },
    ]);
  });

  test("emits a single user frame even when there are no prompt entries", async () => {
    await expect(drain(buildPromptStream([], []))).resolves.toStrictEqual([
      {
        type: "user",
        session_id: "",
        parent_tool_use_id: null,
        message: { role: "user", content: [] },
      },
    ]);
  });

  const retentionCases: ReadonlyArray<
    [string, CacheRetention | undefined, string | undefined, string | undefined, object]
  > = [
    ["explicit none overrides both environments", "none", "long", "short", {}],
    [
      "explicit short overrides both environments",
      "short",
      "none",
      "long",
      { cache_control: short },
    ],
    ["explicit long overrides both environments", "long", "short", "none", { cache_control: long }],
    ["request long overrides runner none", undefined, "long", "none", { cache_control: long }],
    ["request none overrides runner long", undefined, "none", "long", {}],
    ["request short overrides runner long", undefined, "short", "long", { cache_control: short }],
    [
      "an unknown request setting masks runner long",
      undefined,
      "unrecognized",
      "long",
      { cache_control: short },
    ],
    ["an empty request setting masks runner long", undefined, "", "long", { cache_control: short }],
    [
      "runner long applies without a request setting",
      undefined,
      undefined,
      "long",
      { cache_control: long },
    ],
    ["runner none applies without a request setting", undefined, undefined, "none", {}],
    ["default retention is short", undefined, undefined, undefined, { cache_control: short }],
  ];

  test.each(retentionCases)(
    "applies retention to both marked wire blocks when %s",
    async (_label, cacheRetention, requestEnv, runnerEnv, mark) => {
      const request = requestFixture({
        promptBlocks: [
          textBlock("Stable preamble"),
          textBlock("<user>\n[image 0: image/png]\n</user>", [
            { data: "cG5n", mediaType: "image/png" },
          ]),
          textBlock("Continue from the final conversation entry above."),
        ],
        cacheBreakpoints: [0, 1],
        toolNames: new Set(),
      });
      const frames = await withWorkspace(async ({ root }) => {
        const { prompt } = await capturedParameters(
          request,
          sonnet,
          requestOptions(cacheRetention, requestEnv),
          {
            claudeExecutable: `${root}/no-claude`,
            sdkEnvironment: { PI_CACHE_RETENTION: runnerEnv },
            async *runSdkQuery() {
              yield resultMessage();
            },
          },
        );
        return drain(sdkPromptFixture(prompt));
      });
      expect(frames).toStrictEqual([
        {
          type: "user",
          session_id: "",
          parent_tool_use_id: null,
          message: {
            role: "user",
            content: [
              { type: "text", text: "Stable preamble", ...mark },
              { type: "text", text: "<user>\n[image 0: image/png]\n</user>" },
              { ...pngWire, ...mark },
              closeWire,
            ],
          },
        },
      ]);
    },
  );
});

const invalid = "An extension returned an invalid request for Claude, so nothing was sent.";
const originalData = {
  promptBlocks: [
    { text: "original", images: [{ data: "YQ==", mediaType: "image/png" }] },
    { text: "tail", images: [] },
  ],
  cacheBreakpoints: [0],
};
const editedData = {
  promptBlocks: [
    { text: "changed", images: [{ data: "Yg==", mediaType: "image/jpeg" }] },
    { text: "tail", images: [] },
  ],
  cacheBreakpoints: [1],
};
const replacementData = {
  promptBlocks: [{ text: "replacement", images: [{ data: "Yw==", mediaType: "image/webp" }] }],
  cacheBreakpoints: [0],
};
const blocks = Array.from({ length: 5 }, () => ({ text: "fixture", images: [] }));
const image = { data: "YQ==", mediaType: "image/png" };
const boundary = "a".repeat(16_777_216);
const tooLong = `${boundary}a`;

function payloadWithImages(images: ReadonlyArray<unknown>) {
  return { promptBlocks: [{ text: "fixture", images }], cacheBreakpoints: [] };
}
function editInPlace(payload: unknown) {
  assert(
    typeof payload === "object" &&
      payload !== null &&
      "promptBlocks" in payload &&
      "cacheBreakpoints" in payload,
  );
  const { promptBlocks, cacheBreakpoints } = payload;
  assert(Array.isArray(promptBlocks) && Array.isArray(cacheBreakpoints));
  const first: unknown = promptBlocks[0];
  assert(typeof first === "object" && first !== null && "images" in first);
  assert(Array.isArray(first.images));
  Reflect.set(first, "text", "changed");
  const picture: unknown = first.images[0];
  assert(typeof picture === "object" && picture !== null);
  Reflect.set(picture, "data", "Yg==");
  Reflect.set(picture, "mediaType", "image/jpeg");
  Reflect.set(cacheBreakpoints, "0", 1);
}

function editRoute(draft: unknown) {
  assert(typeof draft === "object" && draft !== null);
  Reflect.set(draft, "model", "synthetic-private-model");
}

const acceptedLimits = [
  [
    "one empty block, no marks, and the minimum MIME length",
    {
      promptBlocks: [{ text: "", images: [{ data: "", mediaType: "m" }] }],
      cacheBreakpoints: [],
    },
  ],
  [
    "4096 blocks, four marks, and maximum text and image sizes",
    {
      promptBlocks: [
        {
          text: boundary,
          images: [
            { data: boundary, mediaType: "m".repeat(256) },
            ...Array.from({ length: 99 }, () => image),
          ],
        },
        ...Array.from({ length: 4095 }, () => ({ text: "", images: [] })),
      ],
      cacheBreakpoints: [0, 1, 2, 4095],
    },
  ],
] as const;

const rejected = [
  ["descending marks", { promptBlocks: blocks, cacheBreakpoints: [2, 1] }],
  ["duplicate marks", { promptBlocks: blocks, cacheBreakpoints: [1, 1] }],
  ["a negative mark", { promptBlocks: blocks, cacheBreakpoints: [-1] }],
  ["a mark equal to the block count", { promptBlocks: blocks, cacheBreakpoints: [5] }],
  ["a fractional mark", { promptBlocks: blocks, cacheBreakpoints: [0.5] }],
  ["five marks", { promptBlocks: blocks, cacheBreakpoints: [0, 1, 2, 3, 4] }],
  ["zero blocks", { promptBlocks: [], cacheBreakpoints: [] }],
  [
    "4097 blocks",
    {
      promptBlocks: Array.from({ length: 4097 }, () => ({ text: "", images: [] })),
      cacheBreakpoints: [],
    },
  ],
  ["101 images", payloadWithImages(Array.from({ length: 101 }, () => image))],
  ["a numeric MIME label", payloadWithImages([{ data: "YQ==", mediaType: 1 }])],
  ["an empty MIME label", payloadWithImages([{ data: "YQ==", mediaType: "" }])],
  ["a 257-character MIME label", payloadWithImages([{ data: "YQ==", mediaType: "m".repeat(257) }])],
  ["oversized image data", payloadWithImages([{ data: tooLong, mediaType: "image/png" }])],
  ["oversized block text", { promptBlocks: [{ text: tooLong, images: [] }], cacheBreakpoints: [] }],
  ["an extra image field", payloadWithImages([{ ...image, private: "synthetic private value" }])],
  [
    "an extra block field",
    {
      promptBlocks: [{ text: "fixture", images: [], private: "synthetic private value" }],
      cacheBreakpoints: [],
    },
  ],
  ["a replacement that sets the route", { ...replacementData, model: "synthetic-private-model" }],
  [
    "a replacement that sets the system prompt",
    { ...replacementData, systemPrompt: "synthetic private system" },
  ],
] as const;

describe("Claude payload observer edits", () => {
  test.each([
    ["does not edit", () => undefined, originalData],
    ["edits text, images and a mark in place", editInPlace, editedData],
    [
      "returns replacement data instead of its in-place edits",
      (payload: unknown) => {
        editInPlace(payload);
        return replacementData;
      },
      replacementData,
    ],
  ] as const)(
    "keeps the original request isolated when the observer %s",
    async (_label, edit, expected) => {
      const request = requestFixture(structuredClone(originalData));
      const seen: Array<unknown> = [];
      const models: Array<unknown> = [];
      const applied = await Effect.runPromise(
        instrumentRequest(
          request,
          sonnet,
          {
            onPayload(payload, model) {
              seen.push(structuredClone(payload));
              models.push(model);
              return edit(payload);
            },
          },
          new AbortController().signal,
        ),
      );
      expect(seen).toStrictEqual([originalData]);
      expect(models).toStrictEqual([sonnet]);
      expect(applied).toStrictEqual({
        ...expected,
        systemPrompt: "stable system prompt",
        toolDescription: "stable tools",
        toolNames: new Set(["read"]),
        tools: [
          {
            name: "read",
            description: "read",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        ],
      });
      expect({
        promptBlocks: request.promptBlocks,
        cacheBreakpoints: request.cacheBreakpoints,
      }).toStrictEqual(originalData);
    },
  );

  test.each([
    [
      "an in-place edit",
      editInPlace,
      [
        { type: "text", text: "changed" },
        { type: "image", source: { type: "base64", data: "Yg==", media_type: "image/jpeg" } },
        { type: "text", text: "tail", cache_control: { type: "ephemeral" } },
      ],
    ],
    [
      "a replacement after an in-place edit",
      (payload: unknown) => {
        editInPlace(payload);
        return replacementData;
      },
      [
        { type: "text", text: "replacement" },
        {
          type: "image",
          source: { type: "base64", data: "Yw==", media_type: "image/webp" },
          cache_control: { type: "ephemeral" },
        },
      ],
    ],
  ] as const)(
    "sends the observed text, images and cache marks for %s to the SDK",
    async (_label, edit, expected) => {
      const sdk = scriptedQuery({ steps: [() => resultMessage()] });
      const run = sdkRunner(sdk.runSdkQuery);
      const request = requestFixture(structuredClone(originalData));
      await expect(drain(run(request, sonnet, { onPayload: edit }))).resolves.toStrictEqual([
        { type: "done", reason: "stop" },
      ]);
      const [call] = sdk.calls;
      assert(call);
      const frames = await drain(sdkPromptFixture(call.prompt));
      expect(frames.map((frame) => sdkContentRecords(frame))).toStrictEqual([expected]);
    },
  );

  test.each(acceptedLimits)("admits %s before opening the SDK", async (_label, replacement) => {
    const request = requestFixture(structuredClone(originalData));
    const sdk = scriptedQuery({ steps: [() => resultMessage()] });
    const events = await drain(
      sdkRunner(sdk.runSdkQuery)(request, sonnet, { onPayload: () => replacement }),
    );
    expect(events).toStrictEqual([{ type: "done", reason: "stop" }]);
    expect(sdk.calls).toHaveLength(1);
    expect(sdk.calls[0]?.options?.systemPrompt).toBe("stable system prompt");
    expect({
      promptBlocks: request.promptBlocks,
      cacheBreakpoints: request.cacheBreakpoints,
    }).toStrictEqual(originalData);
  });

  test("validates the in-place draft when an observer returns undefined", async () => {
    const request = requestFixture(structuredClone(originalData));
    const sdk = scriptedQuery({ steps: [() => resultMessage()] });
    const events = await drain(
      sdkRunner(sdk.runSdkQuery)(request, sonnet, {
        onPayload: editRoute,
      }),
    );
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkInstrumentationError",
      operation: "replacement",
      message: invalid,
    });
    expect(sdk.calls).toStrictEqual([]);
    expect({
      promptBlocks: request.promptBlocks,
      cacheBreakpoints: request.cacheBreakpoints,
    }).toStrictEqual(originalData);
  });

  test.each(rejected)(
    "rejects %s before opening the SDK, without mutating the original",
    async (_label, replacement) => {
      const request = requestFixture(structuredClone(originalData));
      const sdk = scriptedQuery({ steps: [() => resultMessage()] });
      const events = await drain(
        sdkRunner(sdk.runSdkQuery)(request, sonnet, {
          onPayload(payload) {
            editInPlace(payload);
            return replacement;
          },
        }),
      );
      expect(failureOf(events)).toMatchObject({
        _tag: "SdkInstrumentationError",
        operation: "replacement",
        message: invalid,
      });
      expect(sdk.calls).toStrictEqual([]);
      expect({
        promptBlocks: request.promptBlocks,
        cacheBreakpoints: request.cacheBreakpoints,
      }).toStrictEqual(originalData);
    },
  );
});

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
const firstUsage = {
  type: "usage",
  usage: { input: 50, output: 7, cacheRead: 9, cacheWrite: 8, cacheWrite1h: 8 },
} satisfies BridgeEvent;
const alternating: ReadonlyArray<BridgeEvent> = [
  { type: "text_delta", text: "a" },
  firstUsage,
  { type: "text_delta", text: "" },
  { type: "text_delta", text: "b" },
  { type: "thinking_delta", text: "" },
  { type: "text_delta", text: "" },
  { type: "thinking_delta", text: "ab" },
];
const alternatingEvents = [
  ["start"],
  ["text_start", 0],
  ["text_delta", 0, "a"],
  ["text_delta", 0, ""],
  ["text_delta", 0, "b"],
  ["text_end", 0, "ab"],
  ["thinking_start", 1],
  ["thinking_delta", 1, ""],
  ["thinking_end", 1, ""],
  ["text_start", 2],
  ["text_delta", 2, ""],
  ["text_end", 2, ""],
  ["thinking_start", 3],
  ["thinking_delta", 3, "ab"],
  ["thinking_end", 3, "ab"],
];
const alternatingContent = [
  { type: "text", text: "ab" },
  { type: "thinking", thinking: "" },
  { type: "text", text: "" },
  { type: "thinking", thinking: "ab" },
];
const usageTurn = [
  { type: "thinking_delta", text: "a" },
  firstUsage,
  { type: "thinking_delta", text: "b" },
  { type: "text_delta", text: "ab" },
  { type: "thinking_delta", text: "" },
] satisfies Array<BridgeEvent>;
const usageTurnEvents = [
  ["start"],
  ["thinking_start", 0],
  ["thinking_delta", 0, "a"],
  ["thinking_delta", 0, "b"],
  ["thinking_end", 0, "ab"],
  ["text_start", 1],
  ["text_delta", 1, "ab"],
  ["text_end", 1, "ab"],
  ["thinking_start", 2],
  ["thinking_delta", 2, ""],
  ["thinking_end", 2, ""],
];
const usageTurnContent = [
  { type: "thinking", thinking: "ab" },
  { type: "text", text: "ab" },
  { type: "thinking", thinking: "" },
];
const call = { type: "toolCall", id: "probe", name: "read", arguments: { path: "fixture" } };
const limit = {
  type: "failed",
  error: new SdkResultError({ category: "usage-limit", terminalReason: "blocking_limit" }),
} satisfies BridgeEvent;
const usageLimitText = "Claude usage or billing limit reached; `/claude usage` shows your limits.";

const projections = [
  {
    label: "a clean stop without usage",
    prefix: [],
    terminal: { type: "done", reason: "stop" },
    events: [["start"], ["done", "stop"]],
    content: [],
    usage: zeroUsage,
  },
  {
    label: "an alternating reply ending in a clean stop",
    prefix: [
      { type: "thinking_delta", text: "ab" },
      { type: "text_delta", text: "b" },
      { type: "thinking_delta", text: "" },
    ],
    terminal: { type: "done", reason: "stop" },
    events: [
      ["start"],
      ["thinking_start", 0],
      ["thinking_delta", 0, "ab"],
      ["thinking_end", 0, "ab"],
      ["text_start", 1],
      ["text_delta", 1, "b"],
      ["text_end", 1, "b"],
      ["thinking_start", 2],
      ["thinking_delta", 2, ""],
      ["thinking_end", 2, ""],
      ["done", "stop"],
    ],
    content: [
      { type: "thinking", thinking: "ab" },
      { type: "text", text: "b" },
      { type: "thinking", thinking: "" },
    ],
    usage: zeroUsage,
  },
  {
    label: "an output limit with replaced large counts and an hourly split",
    prefix: [
      ...alternating,
      {
        type: "usage",
        usage: {
          input: 2_000_000,
          output: 50,
          cacheRead: 1_000_000,
          cacheWrite: 40,
          cacheWrite1h: 40,
        },
      },
    ],
    terminal: { type: "done", reason: "length" },
    events: [...alternatingEvents, ["done", "length"]],
    content: alternatingContent,
    usage: {
      input: 2_000_000,
      output: 50,
      cacheRead: 1_000_000,
      cacheWrite: 40,
      totalTokens: 3_000_090,
      cacheWrite1h: 40,
    },
  },
  {
    label: "a tool handoff with explicitly zeroed counts and hourly split",
    prefix: [
      ...usageTurn,
      {
        type: "usage",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 },
      },
    ],
    terminal: {
      type: "tool_calls",
      calls: [{ id: "probe", name: "read", arguments: { path: "fixture" } }],
    },
    events: [
      ...usageTurnEvents,
      ["toolcall_start", 3],
      ["toolcall_end", 3, call],
      ["done", "toolUse"],
    ],
    content: [...usageTurnContent, call],
    usage: { ...zeroUsage, cacheWrite1h: 0 },
  },
  {
    label: "a failure with the final hourly split removed",
    prefix: [
      ...alternating,
      { type: "usage", usage: { input: 50, output: 7, cacheRead: 9, cacheWrite: 8 } },
    ],
    terminal: limit,
    events: [...alternatingEvents, ["error", "error"]],
    content: alternatingContent,
    usage: { input: 50, output: 7, cacheRead: 9, cacheWrite: 8, totalTokens: 74 },
  },
] satisfies ReadonlyArray<{
  label: string;
  prefix: ReadonlyArray<BridgeEvent>;
  terminal: BridgeEvent;
  events: ReadonlyArray<ReadonlyArray<unknown>>;
  content: ReadonlyArray<unknown>;
  usage: TokenUsage & { totalTokens: number };
}>;

function adapterFailure(text: string, exit: () => void) {
  return piTurn(async function* () {
    yield { type: "text_delta", text };
    exit();
  });
}

function rejectTerminalPush(stream: AssistantMessageEventStream) {
  const normal = stream.push.bind(stream);
  return (event: AssistantMessageEvent) => {
    if (event.type === "done" || event.type === "error") {
      throw new Error("consumer rejected terminal");
    }
    normal(event);
  };
}

const readingContext = contextFixture({
  messages: [{ role: "user", content: "Read both files." }],
  tools: [
    { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) },
  ],
});

describe("Claude events delivered to Pi", () => {
  test.each(projections)(
    "preserves blocks and final usage for $label",
    async ({ prefix, terminal, events, content, usage }) => {
      const message = await withStderr(async () =>
        expectPiEvents(
          piTurn(async function* () {
            yield* prefix;
            yield terminal;
            yield { type: "text_delta", text: "Late text" };
            yield { type: "done", reason: "length" };
          }),
          events,
        ),
      );
      expect(message.content).toStrictEqual(content);
      const {
        cost: { totalFromProvider, ...cost },
        ...counts
      } = message.usage;
      expect(counts).toStrictEqual(usage);
      expect(cost).toStrictEqual(zeroCost);
      expect(totalFromProvider).not.toBe(true);
    },
  );

  test("closes the text block before handing off both reads in capture order", async () => {
    const sdk = scriptedQuery({
      steps: [
        () => textDelta("Reading both."),
        async (params) => {
          await captureRead(params, "tool-1", "package.json");
          await captureRead(params, "tool-2", "README.md");
          return resultMessage({ terminal_reason: "tool_deferred", stop_reason: "tool_use" });
        },
      ],
    });
    const packageRead = {
      type: "toolCall",
      id: "tool-1",
      name: "read",
      arguments: { path: "package.json" },
    };
    const readmeRead = {
      type: "toolCall",
      id: "tool-2",
      name: "read",
      arguments: { path: "README.md" },
    };
    const message = await expectPiEvents(piTurn(sdkRunner(sdk.runSdkQuery), {}, readingContext), [
      ["start"],
      ["text_start", 0],
      ["text_delta", 0, "Reading both."],
      ["text_end", 0, "Reading both."],
      ["toolcall_start", 1],
      ["toolcall_end", 1, packageRead],
      ["toolcall_start", 2],
      ["toolcall_end", 2, readmeRead],
      ["done", "toolUse"],
    ]);
    expect(message.content).toStrictEqual([
      { type: "text", text: "Reading both." },
      packageRead,
      readmeRead,
    ]);
  });

  test.each([
    [
      "ends without a terminal",
      "Truncated",
      (): undefined => undefined,
      "pi-claude bug: the turn finished without a final result. Report it with `/claude status` output.",
    ],
    [
      "rejects mid-turn",
      "Partial",
      (): never => {
        throw new Error("adapter defect");
      },
      "pi-claude bug: the Claude runner failed unexpectedly. Report it with `/claude status` output.",
    ],
  ] as const)(
    "keeps partial text and fails safely when the adapter %s",
    async (_label, text, exit, errorMessage) => {
      await withStderr(
        async (writes) => {
          const message = await expectPiEvents(adapterFailure(text, exit), [
            ["start"],
            ["text_start", 0],
            ["text_delta", 0, text],
            ["text_end", 0, text],
            ["error", "error"],
          ]);
          expect(message.content).toStrictEqual([{ type: "text", text }]);
          expect(message.errorMessage).toBe(errorMessage);
          expect(writes).toStrictEqual([
            '[claude-error] {"schemaVersion":1,"kind":"defect","errorTag":"SdkProviderDefect"}\n',
          ]);
        },
        { isTTY: false, writeError: Object.assign(new Error("broken pipe"), { code: "EPIPE" }) },
      );
    },
  );

  test.each([
    ["a usage limit", limit, "error", "error", usageLimitText],
    ["a clean stop", { type: "done", reason: "stop" }, "done", "stop", undefined],
  ] as const)(
    "settles once even when Pi rejects the terminal push for %s",
    async (_label, terminal, type, reason, errorMessage) => {
      await withStderr(async () => {
        const admit = Promise.withResolvers<undefined>();
        const stream = piTurn(async function* () {
          await admit.promise;
          yield terminal;
        });
        const push = vi.spyOn(stream, "push").mockImplementation(rejectTerminalPush(stream));
        try {
          admit.resolve(undefined);
          const events = await drain(stream);
          expect(events.map((event) => event.type)).toStrictEqual(["start"]);
          const result = await stream.result();
          expect(result.stopReason).toBe(reason);
          expect(result.errorMessage).toBe(errorMessage);
          expect(result.content).toStrictEqual([]);
          expect(push.mock.calls.map(([event]) => event.type)).toStrictEqual([type]);
          expect(push.mock.calls.at(-1)?.[0]).toMatchObject({ type, reason });
        } finally {
          push.mockRestore();
        }
      });
    },
  );

  test("a clean stop with printed call syntax stages only a validation error", async () => {
    const pulledAfterStop = vi.fn<() => void>();
    const text = 'ok\n<call id="x" tool="mcp__pi__read">{}</call>';
    const stream = piTurn(async function* () {
      yield { type: "text_delta", text };
      yield { type: "done", reason: "stop" };
      pulledAfterStop();
    });
    const id: unknown = expect.stringMatching(/^printed-call-[\da-f-]+$/u);
    const recovery = {
      type: "toolCall",
      id,
      name: "pi_claude_sdk_validation_error",
      arguments: { error: "printed_tool_call" },
    };
    const message = await expectPiEvents(stream, [
      ["start"],
      ["text_start", 0],
      ["text_delta", 0, text],
      ["text_end", 0, text],
      ["toolcall_start", 1],
      ["toolcall_end", 1, recovery],
      ["done", "toolUse"],
    ]);
    expect(pulledAfterStop).not.toHaveBeenCalled();
    expect(message.content).toStrictEqual([{ type: "text", text }, recovery]);
    const tool = message.content[1];
    assert(tool?.type === "toolCall");
    const second = await piTurn(async function* () {
      yield { type: "text_delta", text };
      yield { type: "done", reason: "stop" };
    }).result();
    expect(second.content).toStrictEqual([{ type: "text", text }, recovery]);
    const secondTool = second.content[1];
    assert(secondTool?.type === "toolCall");
    expect(secondTool.id).not.toBe(tool.id);
  });
});
