import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Schema } from "effect";

const FINISHED = ["subagents:completed", "subagents:failed", "subagents:resumed"] as const;

const isReport = Schema.is(Schema.Struct({ id: Schema.String }));
const isCollection = Schema.is(Schema.Struct({ agent_id: Schema.String }));

export function trackSubagents(pi: Pick<ExtensionAPI, "on" | "events">): () => boolean {
  let service: ReturnType<typeof getSubagentsService>;
  const uncollected = new Set<string>();

  pi.on("session_start", () => {
    service = getSubagentsService();
  });

  pi.on("input", (event, ctx) => {
    if (event.source !== "extension" && ctx.isIdle()) {
      uncollected.clear();
    }
  });

  pi.on("message_end", ({ message }) => {
    if (
      message.role === "custom" &&
      message.customType === "subagent-notification" &&
      isReport(message.details)
    ) {
      uncollected.delete(message.details.id);
    }
  });

  pi.on("tool_result", (event) => {
    if (!event.isError && event.toolName === "get_subagent_result" && isCollection(event.input)) {
      uncollected.delete(event.input.agent_id);
    }
  });

  for (const channel of FINISHED) {
    pi.events.on(channel, (report) => {
      if (!isReport(report)) {
        return;
      }

      if (service?.getRecord(report.id)?.isBackground === true) {
        uncollected.add(report.id);
      } else {
        uncollected.delete(report.id);
      }
    });
  }

  return () => uncollected.size > 0 || service?.hasRunning() === true;
}
