import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSubagentsService } from "@gotgenes/pi-subagents";
import { Schema } from "effect";

const REPORTS = [
  "subagents:completed",
  "subagents:failed",
  "subagents:resumed",
  "subagents:update",
] as const;

const isReport = Schema.is(Schema.Struct({ id: Schema.String }));
const isCollection = Schema.is(Schema.Struct({ agent_id: Schema.String }));

export function trackSubagents(pi: Pick<ExtensionAPI, "on" | "events">): () => boolean {
  let service: ReturnType<typeof getSubagentsService>;
  let runActive = false;
  const uncollected = new Set<string>();

  pi.on("session_start", () => {
    service = getSubagentsService();
  });

  pi.on("agent_start", () => {
    runActive = true;
  });

  pi.on("agent_settled", () => {
    runActive = false;
    uncollected.clear();
  });

  pi.on("tool_result", (event) => {
    if (event.toolName === "get_subagent_result" && isCollection(event.input)) {
      uncollected.delete(event.input.agent_id);
    }
  });

  for (const channel of REPORTS) {
    pi.events.on(channel, (report) => {
      if (runActive && isReport(report) && service?.getRecord(report.id)?.isBackground === true) {
        uncollected.add(report.id);
      }
    });
  }

  return () => uncollected.size > 0 || service?.hasRunning() === true;
}
