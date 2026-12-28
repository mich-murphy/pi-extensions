import { describe, expect, test } from "vitest";
import { bundle } from "../bundle.ts";
import type { Snapshot } from "../snapshot.ts";

const PAGE = "text/html; charset=utf-8";

function snapshotOf(
  files: Readonly<Record<string, string | Uint8Array<ArrayBuffer>>>,
  folder = true,
): Snapshot {
  return {
    folder,
    files: Object.entries(files).map(([path, content]) => ({
      path,
      bytes: typeof content === "string" ? new TextEncoder().encode(content) : content,
    })),
    skipped: [],
    ignoredByGit: false,
  };
}

async function exportSession(session: Uint8Array) {
  return new TextEncoder().encode(`exported ${session.byteLength}`);
}

async function noSessions(): Promise<never> {
  throw new Error("Nothing here is a session");
}

describe("preparing a snapshot to publish", () => {
  test("sends a Markdown file as it is and takes its title", async () => {
    const result = await bundle(
      "plan.md",
      snapshotOf({ "plan.md": "# Plan\n" }, false),
      noSessions,
    );

    expect(result).toMatchObject({ title: "Plan", entry: "index.md", hasSession: false });
    expect(result.files.map(({ path, type }) => [path, type])).toStrictEqual([
      ["index.md", "text/markdown; charset=utf-8"],
    ]);
  });

  test("opens a folder at its index", async () => {
    const files = { "assets/app.js": "1", "index.html": "<title>Site</title>", "index.md": "# No" };

    await expect(bundle("site", snapshotOf(files), noSessions)).resolves.toMatchObject({
      title: "Site",
      entry: "index.html",
    });
  });

  test("accepts a recording as a folder's index", async () => {
    const files = { "index.cast": '{"version":2}\n', "notes.txt": "x" };

    await expect(bundle("demo", snapshotOf(files), noSessions)).resolves.toMatchObject({
      entry: "index.cast",
    });
  });

  test("leaves the entry open when a folder has no index", async () => {
    const result = await bundle("notes", snapshotOf({ "a.txt": "x" }), noSessions);

    expect(result).toMatchObject({ title: "notes", entry: undefined });
  });

  test("adds the page that Pi exports for a session", async () => {
    const session = '{"type":"session","version":3}\n';
    const result = await bundle(
      "s.jsonl",
      snapshotOf({ "s.jsonl": session }, false),
      exportSession,
    );

    expect(result).toMatchObject({ title: "Pi session", entry: "index.jsonl", hasSession: true });
    expect(result.files.map(({ path }) => path)).toStrictEqual(["index.jsonl", "index.jsonl.html"]);
    expect(new TextDecoder().decode(result.files[1]?.bytes)).toBe(`exported ${session.length}`);
  });

  test("sends TypeScript as text and binary files as they are", async () => {
    const { files } = await bundle(
      "site",
      snapshotOf({ "a.ts": "let a;", "b.bin": new Uint8Array([0xff, 0xfe]), "index.html": "x" }),
      noSessions,
    );

    expect(files.map(({ path, type }) => [path, type])).toStrictEqual([
      ["a.ts", "text/plain; charset=utf-8"],
      ["b.bin", "application/octet-stream"],
      ["index.html", PAGE],
    ]);
  });

  test("names the outside hosts that the viewer will block, but not plain links", async () => {
    const { outsideHosts } = await bundle(
      "site",
      snapshotOf({
        "index.html":
          '<script src="https://cdn.example/a.js"></script><a href="https://link.example">x</a>',
        "a.css": "body{background:url(//img.example/a.png)}",
        "b.md": "![x](https://pics.example/b.png) [y](https://link.example)",
        "c.js": 'fetch("https://code.example")',
      }),
      noSessions,
    );

    expect(outsideHosts).toStrictEqual(["cdn.example", "img.example", "pics.example"]);
  });

  test("refuses to publish nothing", async () => {
    await expect(bundle("site", snapshotOf({}), noSessions)).rejects.toThrow("nothing to publish");
  });
});
