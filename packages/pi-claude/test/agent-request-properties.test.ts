import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  composite,
  integers,
  just,
  oneOf,
  sampledFrom,
  text as textGen,
} from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import {
  buildAgentRequest,
  endsWithPrintedToolCall,
  MAX_CACHE_BREAKPOINTS,
} from "../agent-request";
import { buildPromptStream, cacheTtlFor } from "../sdk/prompt-stream";
import { VALIDATION_ERROR_TOOL } from "../validation-recovery";
import { contextFixture, drain, sdkContentRecords } from "./fixtures";
import type { MessageFixture, SdkPromptBlock } from "./fixtures";

const settings = propertySettings(200);
const CONTINUE = "Continue from the final conversation entry above.";
const TAG_NAMES = ["user", "assistant", "call", "results", "result", "past-call", "past-result"];

const STRUCTURAL_TEXT = TAG_NAMES.flatMap((name) => [
  `<${name}`,
  `<${name}>`,
  `</${name}>`,
  `<${name.toUpperCase()}>`,
  `< / ${name}`,
  `<${name} id="x" tool="y">`,
]);

const FRAGMENTS = [
  ...STRUCTURAL_TEXT,
  "< /Result",
  String.raw`<\/results>`,
  "&",
  '"',
  "\n",
  "hi",
  "<past-call id=",
  "</USER>",
  '<result id="zz" tool="x">',
];

const PLAIN_NAMES = ["read", "bash", "gone"];
const NAMES = [...PLAIN_NAMES, VALIDATION_ERROR_TOOL];
const POOL = ["a", "b", "c"];

const tools = ["read", "bash", VALIDATION_ERROR_TOOL].map((name) => ({
  name,
  description: name,
  parameters: Type.Object({}),
}));

function drawText(tc: TestCase, fragments: ReadonlyArray<string> = FRAGMENTS): string {
  return tc.draw(arrays(sampledFrom(fragments), { maxSize: 4 })).join("");
}

type CallModel = {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, string>;
  readonly errored: boolean;
  readonly at: number;
  resultAt?: number;
  isError?: boolean;
};

type Generated = {
  readonly messages: Array<MessageFixture>;
  readonly calls: Array<CallModel>;
  readonly orphans: Array<string>;
  users: number;
};

function drawTranscript(tc: TestCase, maxOps: number, unique: boolean): Generated {
  const out: Generated = { messages: [], calls: [], orphans: [], users: 0 };
  const draw: DrawState = { tc, out, unanswered: [], names: new Map(), unique, serial: 0 };
  const ops = tc.draw(integers({ minValue: 0, maxValue: maxOps }), "ops");

  for (let op = 0; op < ops; op += 1) {
    const kind = tc.draw(integers({ minValue: 0, maxValue: 3 }));

    if (kind === 0) {
      out.users += 1;
      out.messages.push({
        role: "user",
        content: [{ type: "text", text: drawText(tc) }, ...drawImages(tc)],
      });
    } else if (kind === 1) {
      drawAssistant(draw);
    } else {
      drawToolResult(draw, kind);
    }
  }

  return out;
}

type DrawState = {
  readonly tc: TestCase;
  readonly out: Generated;
  readonly unanswered: Array<CallModel>;
  readonly names: Map<string, string>;
  readonly unique: boolean;
  serial: number;
};

const poolId = (tc: TestCase) => tc.draw(sampledFrom(POOL));

type ImageBlock = { type: "image"; data: string; mimeType: string };

function drawImages(tc: TestCase): Array<ImageBlock> {
  return tc.draw(
    arrays(
      composite((inner) => ({
        type: "image" as const,
        data: inner.draw(sampledFrom(["AA==", "QQ==", "aW1hZ2U="])),
        mimeType: inner.draw(sampledFrom(["image/png", "image/jpeg", "image/webp"])),
      })),
      { maxSize: 2 },
    ),
  );
}

function drawAssistant(draw: DrawState): void {
  const { tc, out, unanswered, unique } = draw;
  const stopReason = tc.draw(sampledFrom(["stop", "toolUse", "error", "aborted"] as const));

  const content: Extract<MessageFixture, { role: "assistant" }>["content"] = [
    { type: "text", text: drawText(tc) },
  ];

  const count = tc.draw(integers({ minValue: 0, maxValue: 3 }));

  for (let index = 0; index < count; index += 1) {
    const id = unique ? `call-${draw.serial++}` : poolId(tc);
    const name = nameFor(draw, id, NAMES);
    const args = { a: drawText(tc), "<call": drawText(tc) };
    content.push({ type: "toolCall", id, name, arguments: args });

    const model = {
      id,
      name,
      args,
      errored: stopReason === "error" || stopReason === "aborted",
      at: out.messages.length,
    };

    out.calls.push(model);
    unanswered.push(model);
  }

  out.messages.push({ role: "assistant", content, stopReason });
}

function nameFor(draw: DrawState, id: string, candidates: ReadonlyArray<string>): string {
  const name = draw.names.get(id) ?? draw.tc.draw(sampledFrom(candidates));
  draw.names.set(id, name);

  return name;
}

function drawToolResult(draw: DrawState, kind: number): void {
  const { tc, out, unanswered, unique } = draw;
  let id = poolId(tc);
  const isError = tc.draw(booleans());
  let name = "read";

  if (unique && kind === 2) {
    if (unanswered.length === 0) {
      return;
    }

    const [call] = unanswered.splice(
      tc.draw(integers({ minValue: 0, maxValue: unanswered.length - 1 })),
      1,
    );

    assert.ok(call);
    ({ id, name } = call);
    call.resultAt = out.messages.length;
    call.isError = isError;
  } else if (unique) {
    id = `orphan-${draw.serial++}`;
    out.orphans.push(id);
  } else {
    name = nameFor(draw, id, PLAIN_NAMES);
  }

  out.messages.push({
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: drawText(tc) }, ...drawImages(tc)],
    isError,
  });
}

const build = (messages: ReadonlyArray<MessageFixture>) =>
  buildAgentRequest(contextFixture({ systemPrompt: "system", messages, tools }));

function property(body: (tc: TestCase) => void): void {
  new Hegel(body).settings(settings).runSync();
}

const LT = "<";

const TOKEN =
  /<\s*\/?\s*(?:user|assistant|call|results|result|past-call|past-result)(?=[\s>/]|$)[^>]*>?/giu;

const OPEN_BARE = /^<(?<name>user|assistant|results)>$/u;

const OPEN_ATTR =
  /^<(?<name>call|past-call|result|past-result) id="[^"<>]*" tool="[^"<>]*"(?: error)?>$/u;

const CLOSE = /^<\/(?<name>user|assistant|call|past-call|results|result|past-result)>$/u;

const CHILDREN = new Map<string, ReadonlyArray<string>>(
  Object.entries({
    user: [],
    assistant: ["call", "past-call"],
    results: ["result", "past-result"],
  }),
);

function nestingAllowed(parent: string | undefined, name: string): boolean {
  return parent === undefined
    ? CHILDREN.has(name)
    : (CHILDREN.get(parent)?.includes(name) ?? false);
}

function assertWellFormed(block: string): Array<string> {
  const stack: Array<string> = [];
  const opened: Array<string> = [];

  for (const [token] of block.matchAll(TOKEN)) {
    const open = (OPEN_BARE.exec(token) ?? OPEN_ATTR.exec(token))?.groups?.name;
    const close = CLOSE.exec(token)?.groups?.name;
    assert.ok(
      open !== undefined || close !== undefined,
      `non-canonical token ${JSON.stringify(token)}`,
    );

    if (open === undefined) {
      assert.equal(stack.pop(), close, `unbalanced ${token}`);
    } else {
      assert.ok(nestingAllowed(stack.at(-1), open), `${open} not allowed inside ${stack.at(-1)}`);
      stack.push(open);
      opened.push(open);
    }
  }

  assert.deepEqual(stack, []);

  return opened;
}

const entryBlocks = (blocks: ReadonlyArray<{ text: string }>) =>
  blocks.slice(1, -1).map((block) => block.text);

const entryBlocksWithImages = <B>(blocks: ReadonlyArray<B>) => blocks.slice(1, -1);
const countMatches = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].length;

function assertBreakpoints(blockCount: number, points: ReadonlyArray<number>): void {
  assert.equal(points[0], 0);
  assert.ok(points.length <= MAX_CACHE_BREAKPOINTS, points.join(","));

  for (const [index, point] of points.entries()) {
    assert.ok(point < blockCount - 1, `breakpoint ${point} reaches the closing block`);
    assert.ok(point > (points[index - 1] ?? -1), `not strictly ascending: ${points.join(",")}`);
  }
}

function assertStructure(tc: TestCase, unique: boolean): void {
  const {
    promptBlocks,
    cacheBreakpoints,
    tools: declared,
    toolNames,
  } = build(drawTranscript(tc, 45, unique).messages);

  assertBreakpoints(promptBlocks.length, cacheBreakpoints);
  assert.equal(promptBlocks.at(-1)?.text, CONTINUE);
  assert.ok(declared.every((tool) => tool.name !== VALIDATION_ERROR_TOOL));
  assert.ok(!toolNames.has(VALIDATION_ERROR_TOOL));

  for (const text of entryBlocks(promptBlocks)) {
    assertWellFormed(text);
  }
}

function resultTag(id: string): RegExp {
  return new RegExp(
    String.raw`<(?:past-)?result id="${id}" tool="[^"]*"(?<error> error)?>\n`,
    "gu",
  );
}

function isTimely(call: CallModel, messages: ReadonlyArray<MessageFixture>): boolean {
  return (
    call.resultAt !== undefined &&
    messages.slice(call.at + 1, call.resultAt).every((message) => message.role === "toolResult")
  );
}

function assertCallResult(call: CallModel, generated: Generated, text: string): void {
  const opener = new RegExp(String.raw`<(?:past-)?call id="${call.id}" `, "gu");
  assert.equal(countMatches(text, opener), 1);
  const results = [...text.matchAll(resultTag(call.id))];
  assert.equal(results.length, 1, `${call.id} needs exactly one result`);
  const [match] = results;
  assert.ok(match?.index !== undefined);
  const timely = isTimely(call, generated.messages);
  assert.equal(match.groups?.error !== undefined, !timely || call.isError === true);

  if (!timely) {
    assert.ok(text.slice(match.index + match[0].length).startsWith("No result provided\n</"));
  }
}

function assertResults(tc: TestCase): void {
  const generated = drawTranscript(tc, 14, true);
  const text = entryBlocks(build(generated.messages).promptBlocks).join("\n");

  for (const call of generated.calls) {
    if (call.errored || call.name === VALIDATION_ERROR_TOOL) {
      const seen = countMatches(text, new RegExp(String.raw`id="${call.id}"`, "gu"));
      assert.equal(seen, 0, `${call.id} must not appear`);
    } else {
      assertCallResult(call, generated, text);
    }
  }

  for (const id of generated.orphans) {
    assert.equal(countMatches(text, resultTag(id)), 1);
  }
}

function assertPrefixStable(tc: TestCase): void {
  const { messages } = drawTranscript(tc, 14, tc.draw(booleans(), "unique"));
  let previous = entryBlocksWithImages(build([]).promptBlocks);
  const preamble = build([]).promptBlocks[0];

  for (let length = 1; length <= messages.length; length += 1) {
    const request = build(messages.slice(0, length));
    const current = entryBlocksWithImages(request.promptBlocks);
    assert.deepEqual(request.promptBlocks[0], preamble);
    const mutable = messages[length - 1]?.role === "toolResult" ? 1 : 0;
    assert.ok(current.length >= previous.length);
    assert.deepEqual(
      current.slice(0, previous.length - mutable),
      previous.slice(0, previous.length - mutable),
    );
    previous = current;
  }
}

function assertLongBreakpoints(tc: TestCase): void {
  const count = tc.draw(integers({ minValue: 0, maxValue: 70 }), "entries");
  const messages: Array<MessageFixture> = [];

  for (let index = 0; index < count; index += 1) {
    messages.push(
      tc.draw(booleans())
        ? { role: "assistant", content: [{ type: "text", text: `a${index}` }] }
        : { role: "user", content: `u${index}` },
    );
  }

  const { promptBlocks, cacheBreakpoints } = build(messages);
  assertBreakpoints(promptBlocks.length, cacheBreakpoints);
}

const HOSTILE = ['a"b', `x${LT}user>`, "&amp;", 'q" error="', String.raw`<\/call>`, "ok"];

function assertHostileAttributes(tc: TestCase): void {
  const id = tc.draw(sampledFrom(HOSTILE), "id");
  const name = tc.draw(sampledFrom(HOSTILE), "name");
  const mimeType = tc.draw(sampledFrom(HOSTILE), "mime");

  const blocks = entryBlocks(
    build([
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] },
      {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        isError: false,
        content: [{ type: "image", data: "AA==", mimeType }],
      },
    ]).promptBlocks,
  );

  const opened = blocks.flatMap((block) => assertWellFormed(block));
  assert.deepEqual(opened, ["user", "assistant", "past-call", "results", "past-result"]);
}

function assertCallRoundtrip(call: CallModel, lines: ReadonlyArray<string>): void {
  const line = lines.find((candidate) => candidate.includes(`id="${call.id}" tool=`));
  assert.ok(line !== undefined, `no call line for ${call.id}`);

  const parsed = /^<(?<tag>call|past-call) id="[^"]*" tool="[^"]*">(?<args>.*)<\/\k<tag>>$/u.exec(
    line,
  );

  assert.ok(parsed?.groups?.args !== undefined, `unparseable call line ${line}`);
  assert.deepEqual(JSON.parse(parsed.groups.args), call.args);
}

function assertEscaping(tc: TestCase): void {
  const generated = drawTranscript(tc, 14, true);
  const blocks = entryBlocks(build(generated.messages).promptBlocks);
  const opened = blocks.flatMap((block) => assertWellFormed(block));
  assert.equal(opened.filter((name) => name === "user").length, generated.users);

  const valid = generated.calls.filter(
    (call) => !call.errored && call.name !== VALIDATION_ERROR_TOOL,
  );

  assert.equal(opened.filter((name) => name.endsWith("call")).length, valid.length);
  const lines = blocks.join("\n").split("\n");

  for (const call of valid) {
    assertCallRoundtrip(call, lines);
  }
}

const CALL = `${LT}call id="x" tool="mcp__pi__read">{}${LT}/call>`;
const WILD = [...FRAGMENTS, "{", "}", "```", CALL, '{"type":"toolCall","name":"read"}', " "];

function assertWhitespaceInvariant(tc: TestCase): void {
  const ending = oneOf(textGen({ maxSize: 20 }), just(`\n${CALL}`));
  const text = drawText(tc, WILD) + tc.draw(ending);
  const whitespace = tc.draw(arrays(sampledFrom([" ", "\n", "\t", "\r\n"]))).join("");
  assert.equal(endsWithPrintedToolCall(text + whitespace), endsWithPrintedToolCall(text));
}

function assertFenceRule(tc: TestCase): void {
  const prose = drawText(tc);
  const trailing = tc.draw(sampledFrom(["", " ", "\n\n"]));
  assert.equal(endsWithPrintedToolCall(`${prose}\n${CALL}${trailing}`), true);
  assert.equal(endsWithPrintedToolCall(`${prose}\n\`\`\`\n${CALL}${trailing}`), false);
  assert.equal(endsWithPrintedToolCall(`${prose}\n\`\`\`\n${CALL}\n\`\`\`\n${CALL}`), true);
}

describe("buildAgentRequest properties", () => {
  test.each([true, false])(
    "request structure invariants (unique ids: %s)",
    { timeout: propertyTimeout(10_000) },
    (unique) => {
      property((tc) => {
        assertStructure(tc, unique);
      });
    },
  );

  test("every surviving call has exactly one result, synthesised when missing; errored calls vanish", () => {
    property(assertResults);
  });

  test("appending a message keeps earlier blocks byte-identical, bar the open results block", () => {
    property(assertPrefixStable);
  });

  test("breakpoint invariants hold when entries exceed the lookback window", () => {
    property(assertLongBreakpoints);
  });

  test("hostile ids, tool names and media types stay inside their attributes", () => {
    property(assertHostileAttributes);
  });
});

describe("transcript escaping properties", () => {
  test("hostile text and arguments never forge structure, and JSON arguments roundtrip", () => {
    property(assertEscaping);
  });
});

describe("endsWithPrintedToolCall properties", () => {
  test("never throws, and trailing whitespace changes nothing", () => {
    property(assertWhitespaceInvariant);
  });

  test("a call tag after prose is printed unless an unclosed fence encloses it", () => {
    property(assertFenceRule);
  });
});

const AC_REACH = [
  "steady",
  "new-session",
  "grouped-25",
  "no-intermediate-needed",
  "intermediate-needed",
  "cache-off",
  "long-ttl",
] as const;

const RETENTION = [
  { setting: "none", control: undefined },
  { setting: "short", control: { type: "ephemeral" } },
  { setting: "long", control: { type: "ephemeral", ttl: "1h" } },
] as const;

type Retention = (typeof RETENTION)[number];

function padding(count: number, image: ImageBlock): Array<ImageBlock> {
  return Array.from({ length: count }, () => image);
}

function userEntry(text: string, images: Array<ImageBlock>): MessageFixture {
  return { role: "user", content: [{ type: "text", text }, ...images] };
}

function exchange(
  turn: number,
  count: number,
  images: Array<ImageBlock>,
  text: string,
): Array<MessageFixture> {
  const calls = Array.from({ length: count }, (_, index) => ({
    type: "toolCall" as const,
    id: `call-${turn}-${index}`,
    name: "read",
    arguments: {},
  }));
  return [
    { role: "assistant", content: calls, stopReason: "toolUse" },
    ...calls.map(({ id, name }, index): MessageFixture => ({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      isError: false,
      content: [{ type: "text", text: `${index}: ${text}` }, ...(index === 0 ? images : [])],
    })),
  ];
}

function expectedCacheTails(
  tails: ReadonlyArray<number>,
  previous: number | undefined,
  last: number,
): Array<number> {
  if (previous === undefined) {
    return [0, last];
  }

  const anchors = [0, previous, last];
  const cuts = [
    [previous, last],
    [0, previous],
  ] as const;
  const extra = cuts
    .flatMap(([start, end]) =>
      end - start <= 20
        ? []
        : tails.filter((tail) => tail > start && tail < end && tail >= end - 20),
    )
    .at(0);

  return extra === undefined ? anchors : [...anchors, extra].toSorted((a, b) => a - b);
}

const unmark = ({ cache_control: _cache, ...content }: SdkPromptBlock) => content;

async function cacheSnapshot(
  messages: ReadonlyArray<MessageFixture>,
  retention: Retention,
  widths: ReadonlyArray<number>,
  previous: number | undefined,
) {
  const request = build(messages);
  const [message] = await drain(
    buildPromptStream(
      request.promptBlocks,
      request.cacheBreakpoints,
      cacheTtlFor(retention.setting),
    ),
  );
  const wire = sdkContentRecords(message);
  let end = -1;
  const tails = widths.map((width) => (end += width));
  const expected = expectedCacheTails(tails, previous, end);
  assert.equal(
    wire.length,
    end + 2,
    "one wire text block per prompt entry, plus image padding and continuation",
  );
  assert.deepEqual(wire.at(-1), { type: "text", text: CONTINUE });
  const marks = wire.flatMap((block, index) =>
    block.cache_control ? [[index, block.cache_control]] : [],
  );
  assert.deepEqual(
    marks,
    retention.control ? expected.map((tail) => [tail, retention.control]) : [],
    "wire cache anchors and TTL",
  );
  return { request, wire, end };
}

type CacheSnapshot = Awaited<ReturnType<typeof cacheSnapshot>>;

function assertFreshSession(prior: CacheSnapshot, fresh: CacheSnapshot): void {
  assert.deepEqual(prior.wire[0], fresh.wire[0], "fresh sessions share the marked preamble");
  assert.notDeepEqual(prior.wire[1], fresh.wire[1]);
  assert.equal(prior.request.systemPrompt, fresh.request.systemPrompt);
  assert.deepEqual(prior.request.tools, fresh.request.tools);
}

function assertReusedPrefix(prior: CacheSnapshot, current: CacheSnapshot, count: number): void {
  const grouped = current.wire[prior.end + 2];
  assert.equal(grouped?.type, "text");
  assert.equal(countMatches(grouped?.text ?? "", /^<result id="call-/gmu), count);
  assert.deepEqual(
    current.wire.slice(0, prior.end + 1).map((block) => unmark(block)),
    prior.wire.slice(0, prior.end + 1).map((block) => unmark(block)),
    "content through the previous tail is unchanged",
  );
  assert.equal(current.request.systemPrompt, prior.request.systemPrompt);
  assert.deepEqual(current.request.tools, prior.request.tools);
}

type CacheHit = Hit<(typeof AC_REACH)[number]>;

function markCacheTurn(
  retention: Retention,
  {
    turn,
    gap,
    count,
    resultImages,
  }: { turn: number; gap: number; count: number; resultImages: number },
  hit: CacheHit,
): void {
  if (retention.control) {
    hit("steady");
    if (turn === 2) {
      hit(gap > 20 ? "intermediate-needed" : "no-intermediate-needed");
    }
  }
  if (count === 25 && resultImages === 0) {
    hit("grouped-25");
  }
}

async function assertCacheReplay(tc: TestCase, hit: CacheHit): Promise<void> {
  const retention = tc.draw(sampledFrom(RETENTION), "retention");
  const turns = tc.draw(integers({ minValue: 2, maxValue: 5 }), "turns");
  const gap = tc.draw(sampledFrom([19, 20, 21, 22, 24]), "second turn wire gap");
  const first = drawText(tc);
  const images = tc.draw(integers({ minValue: 0, maxValue: 2 }), "first user image count");
  const image: ImageBlock = {
    type: "image",
    mimeType: "image/png",
    data: tc.draw(sampledFrom(["AA==", "QQ=="])),
  };
  const history = [userEntry(`session A ${first}`, padding(images, image))];
  const widths = [1, 1 + images];
  let prior = await cacheSnapshot(history, retention, widths, undefined);
  const fresh = await cacheSnapshot(
    [userEntry(`session B ${first}`, [])],
    retention,
    [1, 1],
    undefined,
  );
  assertFreshSession(prior, fresh);
  hit("new-session");

  for (let turn = 2; turn <= turns; turn += 1) {
    const count = tc.draw(sampledFrom([1, 2, 4, 25]), "grouped results");
    const resultImages = turn === 2 ? Math.max(0, gap - 21) : 0;
    const userImages =
      turn === 2 ? gap - resultImages - 3 : tc.draw(integers({ minValue: 0, maxValue: 3 }));
    const text = drawText(tc);
    history.push(
      ...exchange(turn, count, padding(resultImages, image), text),
      userEntry(`turn ${turn} ${text}`, padding(userImages, image)),
    );
    widths.push(1, 1 + resultImages, 1 + userImages);
    tc.note(
      `turn ${turn}: ${count} grouped results, widths ${widths.join(",")}, previous wire tail ${prior.end}`,
    );
    const current = await cacheSnapshot(history, retention, widths, prior.end);
    assertReusedPrefix(prior, current, count);
    markCacheTurn(retention, { turn, gap, count, resultImages }, hit);
    prior = current;
  }
  if (retention.setting === "none") {
    hit("cache-off");
  }
  if (retention.setting === "long") {
    hit("long-ttl");
  }
}

describe("provider cache reuse proxy", () => {
  test(
    "growing history preserves the previous reusable boundary",
    { timeout: propertyTimeout(5000, 100) },
    async () => {
      await reachRun(propertySettings(100), AC_REACH, assertCacheReplay);
    },
  );
});
