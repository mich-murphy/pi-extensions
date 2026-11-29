import { describe, expect, test } from "vitest";
import type { PromptBlock } from "../agent-request";
import { buildPromptStream, cacheTtlFor } from "../sdk/prompt-stream";
import type { CacheTtl } from "../sdk/prompt-stream";
import { drain, textBlock } from "./fixtures";

const CACHE_CONTROL = { type: "ephemeral" };

const UNSUPPORTED_NOTE = {
  type: "text",
  text: '[Image data omitted from transcript: unsupported mime type "image/bmp"]',
};

const png = { data: "c3VwcG9ydGVk", mediaType: "image/png" };

const pngBlock = {
  type: "image",
  source: { type: "base64", media_type: "image/png", data: png.data },
};

const bmp = { data: "dW5zdXBwb3J0ZWQ=", mediaType: "image/bmp" };

async function contentOf(
  blocks: ReadonlyArray<PromptBlock>,
  cacheBreakpoints: ReadonlyArray<number> = [],
  ttl?: CacheTtl,
) {
  const messages = await drain(buildPromptStream(blocks, cacheBreakpoints, ttl));
  expect(messages).toHaveLength(1);
  expect(messages[0]).toMatchObject({ type: "user", parent_tool_use_id: null });

  return messages[0]?.message.content;
}

describe("buildPromptStream", () => {
  test("puts the cache breakpoint on the last image, not the text block, when a cached entry carries images", async () => {
    const jpeg = { data: "c2Vjb25k", mediaType: "image/jpeg" };

    await expect(contentOf([textBlock("entry", [png, jpeg])], [0])).resolves.toStrictEqual([
      { type: "text", text: "entry" },
      pngBlock,
      {
        type: "image",
        source: { type: "base64", media_type: "image/jpeg", data: jpeg.data },
        cache_control: CACHE_CONTROL,
      },
    ]);
  });

  test("puts the cache breakpoint on the degraded text note when the last image of a cached entry is unsupported", async () => {
    await expect(contentOf([textBlock("entry", [png, bmp])], [0])).resolves.toStrictEqual([
      { type: "text", text: "entry" },
      pngBlock,
      { ...UNSUPPORTED_NOTE, cache_control: CACHE_CONTROL },
    ]);
  });

  test.each([[undefined, "5m"]] as const)(
    "maps Pi cacheRetention %s to the %s lifetime",
    (retention, ttl) => {
      expect(cacheTtlFor(retention)).toBe(ttl);
    },
  );

  test.each([["none", "none"]] as const)(
    "PI_CACHE_RETENTION=%s selects the %s lifetime when the request sets none",
    (value, ttl) => {
      expect(cacheTtlFor(undefined, value)).toBe(ttl);
    },
  );
});
