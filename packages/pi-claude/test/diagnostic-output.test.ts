import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { Effect, Schema } from "effect";
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { cacheDiagnosticsTracker, parseCacheDiagnosticsMode } from "../cache-diagnostics";
import type { CacheDiagnosticsMode } from "../cache-diagnostics";
import { SdkQueryError } from "../sdk/errors";
import { writeSdkFailureDiagnostic } from "../sdk/failure-diagnostics";
import { textBlock } from "./fixtures";

const decodeDiagnosticRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

const stderr = process.stderr;
const ttyDescriptor = Object.getOwnPropertyDescriptor(stderr, "isTTY");
const write = vi.fn<typeof stderr.write>().mockReturnValue(true);

function setTerminalStderr(isTTY: boolean | undefined): void {
  Object.defineProperty(stderr, "isTTY", { configurable: true, value: isTTY });
}

function emitCacheDiagnostics(mode: CacheDiagnosticsMode = "enabled"): void {
  const tracker = Effect.runSync(cacheDiagnosticsTracker(mode));
  assert(tracker !== undefined);

  const recordUsage = tracker("claude/sonnet", {
    promptBlocks: [textBlock("stable")],
    cacheBreakpoints: [0],
  });

  recordUsage({ input: 100, output: 10, cacheRead: 50, cacheWrite: 0 });
}

describe("terminal-safe diagnostic output", () => {
  beforeEach(() => {
    write.mockClear();
    vi.spyOn(stderr, "write").mockImplementation(write);
  });

  afterEach(() => {
    vi.restoreAllMocks();

    if (ttyDescriptor === undefined) {
      Reflect.deleteProperty(stderr, "isTTY");
    } else {
      Object.defineProperty(stderr, "isTTY", ttyDescriptor);
    }
  });

  test.each([undefined])("failure diagnostics with redirected stderr.isTTY=%s", (isTTY) => {
    setTerminalStderr(isTTY);
    writeSdkFailureDiagnostic(SdkQueryError.cancelled("iterate", "stop"));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      '[claude-error] {"schemaVersion":1,"kind":"cancelled","errorTag":"SdkQueryError","operation":"iterate"}\n',
    );
  });

  test("enabled cache request and usage diagnostics never write to terminal stderr", () => {
    setTerminalStderr(true);
    emitCacheDiagnostics();
    expect(write).not.toHaveBeenCalled();
  });

  test.each([undefined])("cache diagnostics with redirected stderr.isTTY=%s", (isTTY) => {
    setTerminalStderr(isTTY);
    emitCacheDiagnostics();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/^\[claude-cache\] \{"type":"request",.*\}\n$/u),
    );
    expect(write).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/^\[claude-cache\] \{"type":"usage",.*\}\n$/u),
    );
  });

  test("disabled cache diagnostics stay disabled with redirected stderr", () => {
    setTerminalStderr(false);
    expect(Effect.runSync(cacheDiagnosticsTracker("disabled"))).toBeUndefined();
  });

  test.each([
    [{ PI_CLAUDE_CACHE_DIAGNOSTICS: "" }, "disabled"],

    [{ PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: "", PI_CLAUDE_CACHE_DIAGNOSTICS: "1" }, "enabled"],
  ])("parses the diagnostics switches %j", (environment, expected) => {
    expect(parseCacheDiagnosticsMode(environment)).toStrictEqual(expected);
  });

  test("appends owner-only JSONL to the diagnostics file even on a terminal, never throwing", () => {
    setTerminalStderr(true);
    const directory = mkdtempSync(join(tmpdir(), "pi-claude-cache-"));
    onTestFinished(() => {
      rmSync(directory, { recursive: true, force: true });
    });
    const file = join(directory, "cache.jsonl");

    emitCacheDiagnostics({ file });
    emitCacheDiagnostics({ file });

    const records = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => decodeDiagnosticRecord(line));

    expect(records).toMatchObject([
      { type: "request" },
      { type: "usage" },
      { type: "request" },
      { type: "usage" },
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(write).not.toHaveBeenCalled();
    expect(() => {
      emitCacheDiagnostics({ file: join(directory, "missing", "cache.jsonl") });
    }).not.toThrow();
  });
});
