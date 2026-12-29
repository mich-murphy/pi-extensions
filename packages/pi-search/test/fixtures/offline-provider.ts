import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerScriptedProvider } from "../../../../test-support/scripted-model.ts";

export default function offlineProvider(pi: ExtensionAPI) {
  registerScriptedProvider(pi, {
    provider: "search-pilot",
    api: "search-pilot",
    scriptEnv: "SEARCH_SCRIPT",
    snapshotEnv: "SEARCH_SNAPSHOTS",
  });
}
