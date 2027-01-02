import { Effect, Tracer } from "effect";
import { describe, expect, test } from "vitest";
import { ClaudeSdkVersionSources, inspectClaudeSdkVersions } from "../../sdk-version-status";
import type { ClaudeSdkVersionReads } from "../../sdk-version-status";

const readMetadata = async () => '{"version":"0.0.1-fixture","claudeCodeVersion":"2.1.317"}';
const readVersion = async () => "2.1.317";

function inspect(overrides: Partial<ClaudeSdkVersionReads>) {
  return inspectClaudeSdkVersions().pipe(
    Effect.provide(
      ClaudeSdkVersionSources.fromReads({
        readSdkPackageMetadata: readMetadata,
        readInstalledClaudeVersion: readVersion,
        ...overrides,
      }),
    ),
  );
}

function unreadable(): never {
  throw Object.assign(new Error("package metadata cannot be accessed"), { code: "EACCES" });
}

describe("Claude version probe diagnostics", () => {
  test("preserves the cause of both package-read and metadata-decode failures", async () => {
    const read = Effect.runPromise(inspect({ readSdkPackageMetadata: async () => unreadable() }));
    await expect(read).rejects.toMatchObject({
      _tag: "ClaudeSdkMetadataError",
      cause: { code: "EACCES" },
    });
    const decode = Effect.runPromise(
      inspect({ readSdkPackageMetadata: async () => '{"version":false}' }),
    );
    await expect(decode).rejects.toHaveProperty("cause");
    await expect(decode).rejects.toThrow(/reinstall pi-claude/iu);
  });

  test.each(["Claude Code v2.1.317 (fixture)", "SDK response [2.1.317] channel beta"])(
    "reads the version from %s",
    async (output) => {
      await expect(
        Effect.runPromise(inspect({ readInstalledClaudeVersion: async () => output })),
      ).resolves.toMatchObject({ installedClaudeCode: "2.1.317", belowMinimum: false });
    },
  );

  test("reports distinguishable metadata and executable spans when probing versions", async () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    await Effect.runPromise(inspect({}).pipe(Effect.provideService(Tracer.Tracer, tracer)));
    expect(spans.map(({ name }) => name).join("\n")).toMatch(
      /inspect.*versions\n.*read.*metadata\n.*read.*installed.*version/iu,
    );
    expect(spans.map(({ status }) => status._tag)).toStrictEqual(["Ended", "Ended", "Ended"]);
  });
});
