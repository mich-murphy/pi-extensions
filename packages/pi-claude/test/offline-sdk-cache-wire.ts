import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AgentRequest } from "../agent-request";

const block = z.record(z.string(), z.json());
const wireRequest = z.object({
  tools: z.array(block),
  system: z.union([z.string(), z.array(block)]),
  messages: z.array(z.object({ role: z.string(), content: z.union([z.string(), z.array(block)]) })),
});

type Block = z.infer<typeof block>;
type Wire = z.infer<typeof wireRequest>;
type FramedBlock = { readonly role: string; readonly block: Block };
const ephemeral = { type: "ephemeral" };

function withoutMark({ cache_control: _cacheControl, ...data }: Block): Block {
  return data;
}

function positions(blocks: ReadonlyArray<Block>): Array<number> {
  return blocks.flatMap((item, index) => (item.cache_control === undefined ? [] : [index]));
}

export function captureCacheWire(body: unknown, request: AgentRequest) {
  const wire = wireRequest.parse(body);
  const messages = wire.messages.flatMap(({ role, content }) =>
    typeof content === "string"
      ? [{ role, block: { type: "literal-string", text: content } }]
      : content.map((data) => ({ role, block: data })),
  );
  const blocks = messages.map((item) => item.block);
  const observed = positions(blocks);
  const first = request.promptBlocks[0];
  const begin =
    first === undefined
      ? -1
      : blocks.findIndex((item) => item.type === "text" && item.text === first.text);
  const owned = begin === -1 ? [] : blocks.slice(begin, begin + request.promptBlocks.length);
  const expected = request.promptBlocks.map(({ text }) => ({ type: "text", text }));
  const expectedPositions = request.cacheBreakpoints.map((index) => index + begin);
  const others = [...wire.tools, ...(typeof wire.system === "string" ? [] : wire.system)];

  const resultCounts = owned.flatMap(({ text }) =>
    typeof text === "string" && text.startsWith("<results>\n")
      ? [[...text.matchAll(/<result\b/gu)].length]
      : [],
  );

  return {
    wire,
    resultCounts,
    messages,
    owned,
    begin,
    observed,
    expectedPositions,
    marksMatch:
      begin >= 0 &&
      isDeepStrictEqual(observed, expectedPositions) &&
      observed.every((index) => isDeepStrictEqual(blocks[index]?.cache_control, ephemeral)) &&
      positions(others).length === 0,
    contentMatches: isDeepStrictEqual(
      owned.map((item) => withoutMark(item)),
      expected,
    ),
  };
}

export type Capture = ReturnType<typeof captureCacheWire>;

function stablePrefix(blocks: ReadonlyArray<FramedBlock>, end: number) {
  return blocks
    .slice(0, end + 1)
    .map(({ role, block: data }) => ({ role, block: withoutMark(data) }));
}

function systemBlocks(system: Wire["system"]): ReadonlyArray<Block> {
  return typeof system === "string" ? [{ type: "text", text: system }] : system;
}

function systemDiff(previous: Wire["system"], current: Wire["system"]) {
  const left = systemBlocks(previous);
  const right = systemBlocks(current);

  return Array.from({ length: Math.max(left.length, right.length) }, (_, index) => index).flatMap(
    (index) => {
      const before = left[index];
      const after = right[index];
      if (isDeepStrictEqual(before, after)) {
        return [];
      }

      const billing =
        typeof before?.text === "string" &&
        before.text.startsWith("x-anthropic-billing-header:") &&
        typeof after?.text === "string" &&
        after.text.startsWith("x-anthropic-billing-header:");

      return [{ index, category: billing ? "billing-attribution" : "other" }];
    },
  );
}

export function compareCachePrefix(previous: Capture, current: Capture, sameSession: boolean) {
  const previousTail = previous.observed.at(-1) ?? -1;
  const lastRelative = sameSession ? previousTail - previous.begin : 0;
  const before = previous.begin + lastRelative;
  const after = current.begin + lastRelative;
  const handled = previous.begin >= 0 && current.begin >= 0 && lastRelative >= 0;

  return {
    toolsEqual: isDeepStrictEqual(previous.wire.tools, current.wire.tools),
    systemDifferences: systemDiff(previous.wire.system, current.wire.system),
    prefixEqual:
      handled &&
      isDeepStrictEqual(
        stablePrefix(previous.messages, before),
        stablePrefix(current.messages, after),
      ),
    previousAnchor: handled && current.observed.includes(after),
    advancedTail: !sameSession || (current.observed.at(-1) ?? -1) > after,
  };
}
