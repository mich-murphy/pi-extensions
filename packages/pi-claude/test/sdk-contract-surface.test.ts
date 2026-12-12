import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { resultFailureCategory, safeTerminalReason } from "../sdk/result-failure";
import { AGENT_SDK_PACKAGE, readInstalledSdk, readJson } from "./release-contract";

const manifestSchema = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    platforms: Schema.Record(
      Schema.String,
      Schema.Struct({
        binary: Schema.String,
        checksum: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
        size: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    ),
  }),
);

describe("Claude Agent SDK contract surface", () => {
  test("classifies five_hour_line_reached as a usage limit", () => {
    expect(safeTerminalReason("five_hour_line_reached")).toBe("five_hour_line_reached");
    expect(resultFailureCategory("five_hour_line_reached", undefined)).toBe("usage-limit");
  });

  test("ships a checksummed linux-x64 CLI manifest matching package.json", async () => {
    const installed = await readInstalledSdk();
    const sdkEntry = import.meta.resolve(AGENT_SDK_PACKAGE);
    const manifest = manifestSchema(await readJson(new URL("manifest.json", sdkEntry)));

    expect(manifest.version).toBe(installed.claudeCodeVersion);
    expect(manifest.platforms["linux-x64"]?.binary).toBe("claude");
  });
});
