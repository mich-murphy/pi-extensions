import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerScriptedProvider } from "../../../../test-support/scripted-model.ts";

export default function scriptedModel(pi: ExtensionAPI): void {
  registerScriptedProvider(pi, {
    provider: "herdr-e2e",
    api: "herdr-scripted",
    scriptEnv: "PI_HERDR_SCRIPT",
    snapshotEnv: "PI_HERDR_SNAPSHOT",
  });
}
