import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { bundle } from "../bundle.ts";

const PAGE = "text/html; charset=utf-8";

let root = "";

function write(files: Readonly<Record<string, string | Uint8Array>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

async function exportSession(file: string) {
  return new TextEncoder().encode(`session ${file}`);
}

async function noSessions(): Promise<never> {
  throw new Error("Nothing here is a session");
}

describe("bundling files to publish", () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-artifacts-bundle-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("publishes a Markdown file as a page beside its source", async () => {
    write({ "plan.md": "# Plan\n" });
    const result = await bundle(join(root, "plan.md"), noSessions);

    expect(result).toMatchObject({ title: "Plan", entry: "plan.md.html", skipped: [] });
    expect(result.files.map(({ path, type }) => [path, type])).toStrictEqual([
      ["plan.md", "text/markdown; charset=utf-8"],
      ["plan.md.html", PAGE],
    ]);
  });

  test("opens a folder at its index and leaves out private files", async () => {
    write({
      "index.html": "<title> Site </title>",
      "assets/app.js": "1",
      ".env": "SECRET=1",
      ".git/config": "x",
      "node_modules/a/index.js": "x",
    });
    symlinkSync("/etc/hosts", join(root, "hosts"));
    const result = await bundle(root, noSessions);

    expect(result).toMatchObject({ title: "Site", entry: "index.html" });
    expect(result.files.map(({ path }) => path)).toStrictEqual(["assets/app.js", "index.html"]);
    expect(result.skipped).toStrictEqual([".env", ".git", "hosts", "node_modules"]);
  });

  test("keeps a page that the folder already has for a Markdown file", async () => {
    write({ "index.md": "# Mine", "index.md.html": "theirs" });
    const { entry, files } = await bundle(root, noSessions);

    expect(entry).toBe("index.md");
    expect(files.map(({ path }) => path)).toStrictEqual(["index.md", "index.md.html"]);
  });

  test("shows a Pi session as Pi exports it", async () => {
    write({ "s.jsonl": '{"type":"session","version":3}\n{"type":"message"}\n' });
    const { entry, files, title } = await bundle(join(root, "s.jsonl"), exportSession);

    expect({ entry, title }).toStrictEqual({ entry: "s.jsonl.html", title: "Pi session" });
    expect(new TextDecoder().decode(files[1]?.bytes)).toBe(`session ${join(root, "s.jsonl")}`);
  });

  test("serves TypeScript as text and binary files as they are", async () => {
    write({ "index.html": "x", "a.ts": "let a;", "b.bin": new Uint8Array([0xff, 0xfe]) });
    const { files } = await bundle(root, noSessions);

    expect(files.map(({ path, type }) => [path, type])).toStrictEqual([
      ["a.ts", "text/plain; charset=utf-8"],
      ["b.bin", "application/octet-stream"],
      ["index.html", PAGE],
    ]);
  });

  test("refuses a folder without an index", async () => {
    write({ "a.txt": "x" });

    await expect(bundle(root, noSessions)).rejects.toThrow("no index.html or index.md");
  });

  test("refuses too many files", async () => {
    write({
      "index.html": "x",
      ...Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`${index}.txt`, "x"])),
    });

    await expect(bundle(root, noSessions)).rejects.toThrow("has 501 files. The limit is 500.");
  });

  test("refuses files that are too large", async () => {
    write({ "big.bin": "" });
    truncateSync(join(root, "big.bin"), 50 * 1024 * 1024 + 1);

    await expect(bundle(join(root, "big.bin"), noSessions)).rejects.toThrow("The limit is 50 MB.");
  });
});
