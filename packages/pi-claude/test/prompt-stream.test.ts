import { describe, expect, test } from "vitest";
import { cacheTtlFor } from "../sdk/prompt-stream";

describe("buildPromptStream", () => {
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
