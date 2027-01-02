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

  test("does not duplicate the preamble breakpoint when the transcript starts with an assistant", () => {
    const request = buildAgentRequest(
      transcriptFixture([
        { role: "assistant", content: [{ type: "text", text: "An initial status" }] },
        { role: "user", content: "Continue" },
      ]),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 2]);
  });

  test("keeps the four most useful anchors in a conversation with more than four lookback windows", () => {
    const request = buildAgentRequest(
      transcriptFixture(
        Array.from({ length: 85 }, (_, index) => ({ role: "user", content: `entry ${index}` })),
      ),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 45, 65, 85]);
  });

  test("uses an older gap when the most recent block is too large to bridge", () => {
    const image = { type: "image", data: "YQ==", mimeType: "image/png" } as const;
    const request = buildAgentRequest(
      transcriptFixture([
        ...Array.from({ length: 25 }, (_, index) => ({
          role: "user" as const,
          content: `entry ${index}`,
        })),
        { role: "assistant", content: [{ type: "text", text: "previous answer" }] },
        { role: "user", content: Array.from({ length: 20 }, () => image) },
      ]),
    );
    expect(request.cacheBreakpoints).toStrictEqual([0, 5, 25, 27]);
  });
});
