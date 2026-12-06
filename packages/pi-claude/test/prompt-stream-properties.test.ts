import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, composite, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import type { PromptBlock } from "../agent-request";
import { buildPromptStream } from "../sdk/prompt-stream";
import type { CacheTtl } from "../sdk/prompt-stream";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet } from "./fixtures";

const supported = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
const unsupported = "image/bmp";
const media = [...supported, unsupported] as const;
const unsupportedNote = `[Image data omitted from transcript: unsupported mime type "${unsupported}"]`;

function drawEntry(tc: TestCase) {
  const text = `transcript ${tc.draw(integers({ minValue: 0, maxValue: 999 }))}`;
  const marked = tc.draw(booleans());
  const kinds = tc.draw(arrays(sampledFrom(media), { maxSize: 4 }), "media in entry order");
  const images = kinds.map((mediaType, i) => ({
    mediaType,
    data:
      mediaType === unsupported
        ? `synthetic-private-${i}`
        : Buffer.from(`wire-${text}-${i}`).toString("base64"),
  }));
  return { text, marked, images };
}

const flags = {
  none: {},
  "5m": { cache_control: { type: "ephemeral" } },
  "1h": { cache_control: { type: "ephemeral", ttl: "1h" } },
};

function wireOracle(entries: ReadonlyArray<ReturnType<typeof drawEntry>>, ttl: CacheTtl) {
  return entries.flatMap(({ text, images, marked }) => {
    const tail = marked ? flags[ttl] : {};
    return [
      { type: "text", text, ...(images.length === 0 && tail) },
      ...images.map(({ mediaType, data }, i) => ({
        ...(mediaType === unsupported
          ? { type: "text", text: unsupportedNote }
          : { type: "image", source: { type: "base64", media_type: mediaType, data } }),
        ...(i === images.length - 1 && tail),
      })),
    ];
  });
}

const mediaEdges = ["supported then omitted", "omitted then supported"] as const;

const mediaReach = [...media, ...mediaEdges] as const;

function markMedia(
  { images, marked }: ReturnType<typeof drawEntry>,
  hit: (label: (typeof mediaReach)[number]) => void,
) {
  for (const { mediaType } of images) {
    hit(mediaType);
  }
  const omitted = images.map(({ mediaType }) => mediaType === unsupported);
  if (marked && omitted[0] === false && omitted.at(-1) === true) {
    hit("supported then omitted");
  }
  if (marked && omitted[0] === true && omitted.at(-1) === false) {
    hit("omitted then supported");
  }
}

async function checkWire(tc: TestCase, hit: (label: (typeof mediaReach)[number]) => void) {
  const entries = tc.draw(arrays(composite(drawEntry), { minSize: 1, maxSize: 5 }), "entries");
  const ttl = tc.draw(sampledFrom(["5m", "1h"] as const), "enabled TTL");
  const marks = entries.flatMap(({ marked }, i) => (marked ? [i] : []));
  const [message, ...other] = await drain(buildPromptStream(entries, marks, ttl));
  assert.deepEqual(other, []);
  assert.deepEqual(message?.message.content, wireOracle(entries, ttl));
  assert.ok(!JSON.stringify(message).includes("synthetic-private-"));
  for (const entry of entries) {
    markMedia(entry, hit);
  }
}

const retentionTtls = { none: "none", short: "5m", long: "1h" } as const;
const retentionScenarios = [
  "option beats both envs",
  "request env beats SDK env",
  "SDK env",
  "unknown request env masks SDK",
  "default",
] as const;
const textEntries = [
  { text: "prefix", images: [], marked: true },
  { text: "suffix", images: [], marked: true },
];

async function runnerWire(
  blocks: ReadonlyArray<PromptBlock>,
  options: SimpleStreamOptions,
  sdkEnvironment: Record<string, string>,
) {
  const content: Array<unknown> = [];
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment,
    async *runSdkQuery({ prompt }) {
      assert.ok(typeof prompt !== "string");
      for await (const message of prompt) {
        content.push(message.message.content);
      }
      yield resultMessage();
    },
  });
  await drain(
    run(requestFixture({ promptBlocks: blocks, cacheBreakpoints: [0, 1] }), sonnet, options),
  );
  return content;
}

function drawRetention(tc: TestCase) {
  const scenario = tc.draw(sampledFrom(retentionScenarios), "precedence scenario");
  const value = tc.draw(sampledFrom(["none", "short", "long"] as const), "winning retention");
  const alternate = { none: "long", short: "none", long: "short" } as const;
  const lower = tc.draw(sampledFrom([undefined, "unrecognised"]), "runner env noise");
  return {
    scenario,
    ...{
      "option beats both envs": {
        option: value,
        request: alternate[value],
        sdk: alternate[value],
        ttl: retentionTtls[value],
      },
      "request env beats SDK env": {
        option: undefined,
        request: value,
        sdk: alternate[value],
        ttl: retentionTtls[value],
      },
      "SDK env": { option: undefined, request: undefined, sdk: value, ttl: retentionTtls[value] },
      "unknown request env masks SDK": {
        option: undefined,
        request: "unrecognised",
        sdk: alternate[value],
        ttl: "5m" as const,
      },
      default: {
        option: undefined,
        request: undefined,
        sdk: lower,
        ttl: "5m" as const,
      },
    }[scenario],
  };
}

const retentionReach = [...retentionScenarios, "none"] as const;

async function checkRetention(tc: TestCase, hit: (label: (typeof retentionReach)[number]) => void) {
  const { scenario, option, request, sdk, ttl } = drawRetention(tc);
  const actual = await runnerWire(
    textEntries,
    {
      ...(option !== undefined && { cacheRetention: option }),
      ...(request !== undefined && { env: { PI_CACHE_RETENTION: request } }),
    },
    sdk === undefined ? {} : { PI_CACHE_RETENTION: sdk },
  );
  assert.deepEqual(actual, [wireOracle(textEntries, ttl)]);
  hit(scenario);
  if (ttl === "none") {
    hit("none");
  }
}

describe("prompt stream properties", () => {
  test("mixed attachments flatten in order with a breakpoint on each marked entry's last wire block", async () => {
    await reachRun(propertySettings(80), mediaReach, checkWire);
  });

  test("runner retention follows request option, request environment, runner environment, then default", async () => {
    await reachRun(propertySettings(40), retentionReach, checkRetention);
  });
});
