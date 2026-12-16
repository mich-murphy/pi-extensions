import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { resolveClaudeExecutable } from "../sdk/claude-executable";

function file(path: string, mode: number): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, mode);

  return path;
}

describe("resolveClaudeExecutable", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "claude-executable-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("returns the first executable claude on PATH, skipping empty and non-executable entries", () => {
    file(join(root, "a", "claude"), 0o644);
    mkdirSync(join(root, "b", "claude"), { recursive: true });
    const expected = file(join(root, "c", "claude"), 0o755);
    file(join(root, "d", "claude"), 0o755);

    const path = ["", join(root, "a"), join(root, "b"), join(root, "c"), join(root, "d")].join(
      delimiter,
    );

    expect(resolveClaudeExecutable({ PATH: path, PI_CLAUDE_PATH: "" }, "darwin")).toBe(expected);
  });

  test("returns undefined when nothing is found", () => {
    expect(resolveClaudeExecutable({ PATH: join(root, "missing") }, "darwin")).toBeUndefined();
    expect(resolveClaudeExecutable({}, "linux")).toBeUndefined();
  });

  test("searches PATHEXT names on Windows", () => {
    const expected = file(join(root, "win", "claude.exe"), 0o644);

    expect(resolveClaudeExecutable({ PATH: join(root, "win"), PATHEXT: ".EXE" }, "win32")).toBe(
      expected,
    );
    expect(resolveClaudeExecutable({ PATH: join(root, "win") }, "win32")).toBe(expected);
  });
});
