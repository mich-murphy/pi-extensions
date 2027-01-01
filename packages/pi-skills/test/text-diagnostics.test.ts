import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { diagnosticText } from "../diagnostic-text.ts";
import { ToggleStateFile } from "../state.ts";
import { workspace, writeFile } from "./support/files.ts";
import { readStateFixture, stateFailure, unavailableState } from "./support/state-errors.ts";

function malformedState(path: string, entry: string | undefined) {
  const bytes =
    entry === undefined
      ? "{}"
      : JSON.stringify({ version: 7, files: { [entry]: "invalid choice" }, repositories: {} });
  const failure = readStateFixture(path, bytes);
  if (failure._tag !== "ToggleStateMalformed") {
    throw new Error("Expected malformed state");
  }
  return failure;
}

describe("Untrusted diagnostic text", () => {
  test.each([
    [
      "credentials and long suffix",
      `https://user:password@example.com/?token=secret \u001b[2J\u202e${"x".repeat(1000)}`,
      `[URL omitted] \\u001b[2J\\u202e${"x".repeat(480)}...`,
    ],
    [
      "mixed case URLs and retained words",
      "HtTp://example.invalid/private-token next\thTTpS://example.invalid/a?secret=1 word",
      String.raw`[URL omitted] next\u0009[URL omitted] word`,
    ],
    [
      "controls before URL and secret outside URL",
      "\u009b\u2067 HTTPS://example.invalid/private-token\rsecret=outside\u0007\u061c",
      String.raw`\u009b\u2067 [URL omitted]\u000dsecret=outside\u0007\u061c`,
    ],
    ["512 code units", `🪴${"x".repeat(510)}`, `🪴${"x".repeat(510)}`],
    ["513 code units", `🪴${"x".repeat(511)}`, `🪴${"x".repeat(507)}...`],
    ["512 code units after escaping", `\u001b${"x".repeat(506)}`, `\\u001b${"x".repeat(506)}`],
    [
      "513 code units only after escaping",
      `\u001b${"x".repeat(507)}`,
      `\\u001b${"x".repeat(503)}...`,
    ],
    [
      "long raw input that fits after URL redaction",
      `https://example.invalid/${"x".repeat(1000)} then prose`,
      "[URL omitted] then prose",
    ],
  ])("scrubs before bounding: %s", (_case, value, expected) => {
    expect(diagnosticText(value)).toBe(expected);
  });
});

describe("Safe and actionable state errors", () => {
  test("reports the malformed entry safely without changing its raw classifier fields", () => {
    using w = workspace();
    const path = join(w.root, "\u001b-state");
    const entry = "https://user:password@example.com/";
    const error = malformedState(path, entry);
    expect(error._tag).toBe("ToggleStateMalformed");
    expect(error.path).toBe(path);
    expect(error.entry).toBe(entry);
    expect(error.message).toBe(
      String.raw`pi-skills state at ${w.root}/\u001b-state has an invalid entry for [URL omitted]. Fix or remove that entry, or remove the file to reset all toggles.`,
    );
  });

  test.each([
    [
      "undefined entry",
      undefined,
      "pi-skills state at /tmp/state does not have the expected structure. Fix the file, or remove it to reset all toggles.",
    ],
    [
      "empty entry",
      "",
      "pi-skills state at /tmp/state has an invalid entry for . Fix or remove that entry, or remove the file to reset all toggles.",
    ],
  ])("distinguishes an %s", (_case, entry, message) => {
    using w = workspace();
    const error = malformedState(join(w.root, "state"), entry);
    expect(error.entry).toBe(entry);
    expect(error.message).toBe(message.replace("/tmp/state", join(w.root, "state")));
  });

  test.each([
    ["EROFS", "the file system is read-only. Use a writable agent directory."],
    ["EACCES", "permission denied. Check the file and folder permissions."],
    ["EPERM", "operation not permitted. Check the file and folder permissions."],
    ["ELOCKED", "another Pi session is saving its /skills choices. Try again."],
    ["ENOSPC", "the disk is full. Free some space and try again."],
    ["EDQUOT", "the disk quota is used up. Free some space and try again."],
    ["EISDIR", "the path is a folder, not a file. Move the folder away."],
    ["ENOTDIR", "part of the path is a file, not a folder. Check the agent directory path."],
  ])("gives specific advice for %s without including the underlying cause", (code, advice) => {
    const cause = new Error("private cause");
    const error = unavailableState("load", "/tmp/state", code, cause);
    expect(error._tag).toBe("ToggleStateUnavailable");
    expect(error.code).toBe(code);
    expect(error.operation).toBe("load");
    expect(error.path).toBe("/tmp/state");
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(`Could not load pi-skills state at /tmp/state: ${advice}`);
  });

  test.each([
    [
      "512 printable code units per field",
      479,
      476,
      481,
      `state-\\u001b\\u202e [URL omitted] ${"界".repeat(479)}`,
      `resource-\\u001b\\u202e [URL omitted] ${"界".repeat(476)}`,
      `err-\\u001b\\u202e [URL omitted] ${"界".repeat(481)}`,
    ],
    [
      "513 code units only after escaping",
      480,
      477,
      482,
      `state-\\u001b\\u202e [URL omitted] ${"界".repeat(476)}...`,
      `resource-\\u001b\\u202e [URL omitted] ${"界".repeat(473)}...`,
      `err-\\u001b\\u202e [URL omitted] ${"界".repeat(478)}...`,
    ],
  ] as const)(
    "keeps state error subjects and advice at the fragment limit: %s",
    (_case, pathTail, entryTail, codeTail, safePath, safeEntry, safeCode) => {
      const payload = "\u001b\u202e HtTp://example.invalid/private-token ";
      const rawPath = `state-${payload}${"界".repeat(pathTail)}`;
      const rawEntry = `resource-${payload}${"界".repeat(entryTail)}`;
      const rawCode = `err-${payload}${"界".repeat(codeTail)}`;
      const malformed = malformedState(rawPath, rawEntry);
      expect(malformed.path).toBe(rawPath);
      expect(malformed.entry).toBe(rawEntry);
      expect(malformed.message).toBe(
        `pi-skills state at ${safePath} has an invalid entry for ${safeEntry}. Fix or remove that entry, or remove the file to reset all toggles.`,
      );

      const cause = new Error("private cause");
      const unavailable = unavailableState("update", rawPath, rawCode, cause);
      expect(unavailable.path).toBe(rawPath);
      expect(unavailable.code).toBe(rawCode);
      expect(unavailable.cause).toBe(cause);
      expect(unavailable.message).toBe(
        `Could not update pi-skills state at ${safePath}: the file system reported ${safeCode}. Check the file, its folder permissions and free disk space.`,
      );
    },
  );

  test("sanitizes mixed-case URLs and alternate controls in state paths and unknown codes", () => {
    const error = unavailableState(
      "update",
      "state-\u009b\u2067 hTTpS://example.invalid/private-token é",
      "err-\r\u061c HTTPS://example.invalid/private-token e\u0301",
      new Error("private cause"),
    );
    expect(error.message).toBe(
      "Could not update pi-skills state at state-\\u009b\\u2067 [URL omitted] é: the file system reported err-\\u000d\\u061c [URL omitted] e\u0301. Check the file, its folder permissions and free disk space.",
    );
  });

  test("preserves the original syntax error as the error cause", () => {
    using w = workspace();
    const path = writeFile(join(w.agentDir, "broken.json"), "{");
    const error = stateFailure(new ToggleStateFile(path).load());
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(Object.getOwnPropertyDescriptor(error, "cause")?.enumerable).toBe(true);
  });

  test.each([
    [
      "invalid JSON",
      "{broken",
      "ToggleStateInvalidJson",
      "is not valid JSON. Fix the file, or remove it to reset all toggles.",
    ],
    [
      "newer version",
      '{"version":8}',
      "ToggleStateTooNew",
      "is from a newer pi-skills (version 8; this reads up to 7). Update pi-skills, or remove the file to reset toggles.",
    ],
  ])("sanitizes the state filename when loading %s", (_case, content, tag, advice) => {
    using fixture = workspace();
    const path = writeFile(join(fixture.agentDir, "state-\u001b\u202e.json"), content);
    expect(new ToggleStateFile(path).load()).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: tag,
        path,
        message: `pi-skills state at ${fixture.agentDir}/state-\\u001b\\u202e.json ${advice}`,
      },
    });
  });
});
