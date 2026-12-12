import { readFile } from "node:fs/promises";
import { Schema } from "effect";

export const AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

const sdkMetadataSchema = Schema.Struct({
  version: Schema.String,
  claudeCodeVersion: Schema.String,
});

const decodeSdkMetadata = Schema.decodeUnknownSync(sdkMetadataSchema);

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export async function readJson(url: URL): Promise<Schema.Json> {
  return decodeJson(await readFile(url, "utf8"));
}

export async function readInstalledSdk(): Promise<typeof sdkMetadataSchema.Type> {
  const sdkEntry = import.meta.resolve(AGENT_SDK_PACKAGE);

  return decodeSdkMetadata(await readJson(new URL("package.json", sdkEntry)));
}
