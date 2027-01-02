import { symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import nativePath, { join, win32 } from "node:path";
import { describe, expect, test } from "vitest";
import { parseResourcePath, pathIsInsideOrEqual, resourcePathId } from "../resource-path.ts";
import { workspace, writeFile } from "./support/files.ts";

function useWindowsPathSemantics(): Disposable {
  const restore = {
    relative: nativePath.relative,
    isAbsolute: nativePath.isAbsolute,
    sep: nativePath.sep,
  };
  Object.assign(nativePath, {
    relative: win32.relative,
    isAbsolute: win32.isAbsolute,
    sep: win32.sep,
  });
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      Object.assign(nativePath, restore);
      syncBuiltinESMExports();
    },
  };
}

describe("Lexical resource paths", () => {
  test.each([
    ["root with empty joins", "/", "/", "/"],
    ["root with two nonempty joins", "/", "/a.txt", "/a.txt/.config/..foo/b"],
    ["empty middle join", "/a/b", "/a/b", "/a/b/c.d"],
    ["literal dot-dot prefix", "/a/b", "/a/b/..foo", "/a/b/..foo/bar"],
  ])(
    "includes each constructed descendant and the parent itself: %s",
    (_case, parent, middle, leaf) => {
      expect(pathIsInsideOrEqual(parent, parent)).toBe(true);
      expect(pathIsInsideOrEqual(middle, parent)).toBe(true);
      expect(pathIsInsideOrEqual(leaf, middle)).toBe(true);
      expect(pathIsInsideOrEqual(leaf, parent)).toBe(true);
    },
  );

  test.each([
    ["prefix-sharing neighbour", "/a/bc", "/a/b"],
    ["immediate ancestor", "/a", "/a/b"],
    ["strict ancestor of a deeper child", "/a/b", "/a/b/.config/..foo/bar"],
    ["root as strict ancestor", "/", "/a"],
    ["dot-dot traversal", "/a/b/../c", "/a/b"],
  ])("does not include a %s", (_case, path, parent) => {
    expect(pathIsInsideOrEqual(path, parent)).toBe(false);
  });

  test("refuses another Windows volume and accepts a same-volume descendant", () => {
    using cleanup = new DisposableStack();
    cleanup.use(useWindowsPathSemantics());
    expect(pathIsInsideOrEqual(String.raw`D:\rules\AGENTS.md`, String.raw`C:\rules`)).toBe(false);
    expect(pathIsInsideOrEqual(String.raw`C:\rules\sub\AGENTS.md`, String.raw`C:\rules`)).toBe(
      true,
    );
  });

  test.each([
    ["root", "/", "/"],
    ["repeated separators", "//a///b/", "/a/b"],
    ["dot or dot-dot components", "/a/./b/../c", "/a/c"],
    ["walk above root", "/../a/..", "/"],
    ["literal dot-dot prefix", "/a/..foo", "/a/..foo"],
  ])("normalizes an absolute ID and ignores cwd: %s", (_case, path, expected) => {
    expect(parseResourcePath(path)).toBe(expected);
    expect(parseResourcePath(expected)).toBe(expected);
    expect(resourcePathId(path, "/unrelated/project/src")).toBe(expected);
  });

  test("resolves a relative resource against cwd without dereferencing its symlink", () => {
    using fixture = workspace();
    const link = join(fixture.cwd, "link.md");
    symlinkSync(writeFile(join(fixture.home, "AGENTS.md"), "# Rules\n"), link);
    expect(resourcePathId("sub/../link.md", fixture.cwd)).toBe(link);
    expect(parseResourcePath(link)).toBe(link);
  });

  test.each(["", ".", "../a", "a/../b", "a/b"])("rejects nonabsolute persisted key %j", (path) => {
    expect(parseResourcePath(path)).toBeUndefined();
  });

  test.each(["/\0a/b", "/a\0/b", "/a/b\0"])("rejects NUL in absolute path %j", (path) => {
    expect(parseResourcePath(path)).toBeUndefined();
    expect(() => resourcePathId(path, "/unrelated/project")).toThrow(Error);
  });
});
