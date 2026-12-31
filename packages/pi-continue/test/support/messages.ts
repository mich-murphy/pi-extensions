import type { AssistantMessage } from "@earendil-works/pi-ai";

export const EPOCH = 1_700_000_000_000;
export const FINISHED = "The parser is fixed and tested.";
export const UNFINISHED = "The parser is fixed. The regression test is next.";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export function assistant(
  id: string,
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
  return {
    role: "assistant",
    content,
    model: id,
    provider: "scripted-continue",
    api: "scripted-continue-api",
    stopReason,
    timestamp: EPOCH,
    usage: {
      input: 1,
      output: 1,
      totalTokens: 2,
      cacheRead: 0,
      cacheWrite: 0,
      cost: { ...cost, total: 0 },
    },
    ...(stopReason === "error" ? { errorMessage: "Synthetic stream failure" } : null),
  };
}
