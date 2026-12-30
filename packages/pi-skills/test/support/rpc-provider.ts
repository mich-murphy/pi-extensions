import { appendFileSync, readFileSync } from "node:fs";
import { env } from "node:process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { registerSkillsProvider } from "./scripted-provider.ts";

const decodeScript = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          arguments: Schema.Record(Schema.String, Schema.Json),
        }),
      ),
    ),
  ),
);

export function rpcProvider(pi: ExtensionAPI): void {
  const scriptPath = env.PI_SKILLS_TEST_SCRIPT;
  const logPath = env.PI_SKILLS_TEST_REQUESTS;
  if (scriptPath === undefined || logPath === undefined) {
    throw new Error("Missing offline Pi fixture paths");
  }
  const script = decodeScript(readFileSync(scriptPath, "utf8"));
  registerSkillsProvider(pi, (request, index) => {
    appendFileSync(logPath, `${JSON.stringify(request)}\n`);
    return script[index] ?? [];
  });
}
