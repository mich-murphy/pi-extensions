import { appendFileSync, existsSync, unlinkSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerScriptedProvider } from "../../../../test-support/scripted-model.ts";

export default function model(pi: ExtensionAPI) {
  const agent = getAgentDir();
  process.env.PI_FEEDBACK_NATIVE_STEPS = join(agent, "steps.json");
  process.env.PI_FEEDBACK_NATIVE_SNAPSHOTS = join(agent, "snapshots.jsonl");
  registerScriptedProvider(pi, {
    provider: "feedback-test",
    api: "feedback-native-scripted",
    scriptEnv: "PI_FEEDBACK_NATIVE_STEPS",
    snapshotEnv: "PI_FEEDBACK_NATIVE_SNAPSHOTS",
  });
  pi.registerTool({
    name: "feedback_fixture_fail",
    label: "Fixture failure",
    description: "Return an unstructured synthetic failure",
    parameters: Type.Object({}),
    execute: async () => ({
      content: [{ type: "text", text: "Synthetic extension failure" }],
      details: {},
      isError: true,
    }),
  });
  pi.registerTool({
    name: "feedback_fixture_script_only",
    label: "Script-only fixture",
    description: "Succeed when a script calls it",
    exposure: "codemode",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "Ran" }], details: {} }),
  });
  const marker = join(agent, "fail-next-append");
  const ledger = join(agent, "harness-feedback", "ledger.jsonl");
  const open = fs.open;
  Object.assign(fs, {
    open: async (...args: Parameters<typeof open>) => {
      if (args[0] === ledger && args[1] === "a+" && existsSync(marker)) {
        unlinkSync(marker);
        return open(agent, "a+");
      }
      return open(...args);
    },
  });
  syncBuiltinESMExports();
  pi.on("before_agent_start", () => {
    const tools = pi
      .getAllTools()
      .filter(({ name }) => name === "read" || name === "harness_feedback");
    appendFileSync(join(agent, "registry.jsonl"), `${JSON.stringify(tools)}\n`);
  });
}
