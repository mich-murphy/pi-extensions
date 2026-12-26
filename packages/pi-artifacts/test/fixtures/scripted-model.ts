import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerScriptedProvider } from "../../../../test-support/scripted-model.ts";

export default function scriptedModel(pi: ExtensionAPI): void {
  registerScriptedProvider(pi, {
    provider: "artifacts-e2e",
    api: "artifacts-scripted",
    scriptEnv: "PI_ARTIFACTS_SCRIPT",
    snapshotEnv: "PI_ARTIFACTS_SNAPSHOT",
  });
}
