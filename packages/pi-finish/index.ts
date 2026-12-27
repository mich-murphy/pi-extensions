import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerFinish } from "./finish";
import { trackSubagents } from "./subagents";

export default function finish(pi: ExtensionAPI): void {
  registerFinish(pi, { awaitingSubagents: trackSubagents(pi) });
}
