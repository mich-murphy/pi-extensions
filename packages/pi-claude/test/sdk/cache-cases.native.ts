import { buildAgentRequest } from "../../agent-request";
import { contextFixture } from "../fixtures";
import type { MessageFixture } from "../fixtures";
import type { GeneratedPlan } from "./cases.native";
import { declaration, usingScenario } from "./probe.native";

export const cacheTurns = [
  ["steady", 1],
  ["steady", 2],
  ["steady", 3],
  ["fresh", 1],
  ["fanout", 1],
  ["fanout", 2],
  ["fanout", 3],
] as const;

function history(label: (typeof cacheTurns)[number][0], count: number, extra: number) {
  const messages: Array<MessageFixture> = [];
  if (label === "fanout") {
    for (let i = 0; i < 12 + extra; ++i) {
      messages.push(
        { role: "user", content: `older request ${i}` },
        { role: "assistant", content: [{ type: "text", text: `older response ${i}` }] },
      );
    }
  }
  for (let turn = 1; turn <= count; ++turn) {
    messages.push({ role: "user", content: `${label} request ${turn}` });
    if (turn === count) {
      break;
    }
    const calls =
      label === "fanout"
        ? Array.from({ length: 25 }, (_, i) => ({
            type: "toolCall" as const,
            id: `fanout-${turn}-${i}`,
            name: "read",
            arguments: { path: `fixture-${i}.txt` },
          }))
        : [];
    messages.push(
      { role: "assistant", content: [{ type: "text", text: `ACK${turn}` }, ...calls] },
      ...calls.map((call, i) => ({
        role: "toolResult" as const,
        toolCallId: call.id,
        toolName: "read",
        isError: false,
        content: [{ type: "text" as const, text: `fixture result ${i}` }],
      })),
    );
  }
  return messages;
}

export async function cacheJourney({ suffix, padding, extra, base }: GeneratedPlan["cache"]) {
  const responses = cacheTurns.map((_, i) => {
    const step = i + 1;
    return {
      text: ["cache fixture"],
      counts: { input: base + step, read: 181 + step, write: 43 + step, output: 19 + step },
    };
  });
  return usingScenario({ responses, hello: true }, async (state) => {
    for (const [label, count] of cacheTurns) {
      const context = contextFixture({
        systemPrompt: `Cache fixture ${suffix}\n${"stable system instructions, no side effects. ".repeat(padding)}`,
        tools: [declaration("read", "path")],
        messages: history(label, count, extra),
      });
      await state.probe("sonnet", buildAgentRequest(context));
    }
  });
}
