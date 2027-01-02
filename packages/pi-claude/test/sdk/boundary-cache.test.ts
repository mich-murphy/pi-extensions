import { describe, expect, test } from "vitest";
import { buildAgentRequest } from "../../agent-request";
import { transcriptFixture } from "../fixtures";

describe("cache breakpoint planning", () => {
  test.each([
    [0, [0]],
    [1, [0, 1]],
    [19, [0, 19]],
    [20, [0, 20]],
    [21, [0, 1, 21]],
  ] as const)("marks the exact anchors with %i user entries", (count, expected) => {
    const transcript = transcriptFixture(
      Array.from({ length: count }, (_, index) => ({ role: "user", content: `request ${index}` })),
    );
    expect(buildAgentRequest(transcript).cacheBreakpoints).toStrictEqual(expected);
  });
});
