import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "vitest";
import { download } from "../download.ts";
import { openService } from "../service.ts";

type Files = Readonly<Record<string, string>>;

const ID = "a".repeat(22);
const SAFE: Files = { "index.md": "good" };

let root = "";

async function serve(files: Files, sent = files): Promise<string> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
  const answers = new Map<string, string>([
    [
      `/api/artifacts/${ID}`,
      JSON.stringify({
        id: ID,
        title: "Plan",
        owner: "ben",
        visibility: "organization",
        version: 1,
        lifetimeDays: 30,
        expiresAt: 1,
      }),
    ],
    [
      `/api/artifacts/${ID}/files`,
      JSON.stringify({
        entry: "index.md",
        files: Object.keys(files).map((path) => ({ path, sha256: "" })),
      }),
    ],
    [
      `/api/artifacts/${ID}/downloads`,
      JSON.stringify({
        files: Object.entries(files).map(([path, text], index) => ({
          path,
          bytes: Buffer.byteLength(text),
          sha256: createHash("sha256").update(text).digest("base64"),
          url: `${url}/${index}`,
        })),
      }),
    ],
    ...Object.values(sent).map((text, index): [string, string] => [`/${index}`, text]),
  ]);
  server.on("request", (request, response) => {
    response.end(answers.get(new URL(request.url ?? "", url).pathname));
  });
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });

  return url;
}

async function save(url: string, folder = "acme/copy") {
  return download(
    { id: ID, folder },
    {
      cwd: root,
      home: root,
      destinations: [{ name: "Acme", url, roots: ["~/acme"] }],
      signIn: async () => openService(url, "token"),
      ui: undefined,
      signal: undefined,
    },
  );
}

describe("downloading an artifact", () => {
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-download-")));
    mkdirSync(join(root, "acme/taken"), { recursive: true });
    mkdirSync(join(root, "acme/.pi"));
    mkdirSync(join(root, "other"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each<[string, Files]>([
    ["a parent folder", { "../x": "" }],
    ["a parent folder after a line separator", { "a\u2028/../x": "" }],
    ["an absolute path", { "/x": "" }],
    ["a backslash", { "a\\b": "" }],
    ["a hidden folder", { ".git/config": "" }],
    ["a hidden folder in capitals", { "a/.GIT/config": "" }],
    ["an invisible character before a dot", { "\u200B.git/config": "" }],
    ["installed packages", { "Node_Modules/x/index.js": "" }],
    ["a bare Git repository", { "a/HEAD": "", "a/config": "", "a/objects/x": "", "a/refs/x": "" }],
  ])("saves nothing from a service that sends %s", async (_name, files) => {
    const url = await serve({ ...SAFE, ...files });

    await expect(save(url)).rejects.toThrow("Nothing was saved");
    expect(readdirSync(join(root, "acme")).toSorted()).toStrictEqual([".pi", "taken"]);
    expect(readdirSync(root).toSorted()).toStrictEqual(["acme", "other"]);
  });

  test("saves nothing when a file was changed on the way", async () => {
    const url = await serve(SAFE, { "index.md": "evil" });

    await expect(save(url)).rejects.toThrow("didn't arrive intact");
    expect(readdirSync(join(root, "acme"))).not.toContain("copy");
  });

  test("leaves nothing behind when one file can't be saved", async () => {
    const url = await serve({ ...SAFE, a: "file", "a/b": "inside it" });

    await expect(save(url)).rejects.toThrow(/EEXIST|EISDIR|ENOTDIR/u);
    expect(readdirSync(join(root, "acme"))).not.toContain("copy");
  });

  test("saves only in a new, visible folder that belongs to the company", async () => {
    const url = await serve(SAFE);

    await expect(save(url, "acme/taken")).rejects.toThrow("already exists");
    await expect(save(url, "acme/.pi/skills")).rejects.toThrow("is hidden");
    await expect(save(url, "other/copy")).rejects.toThrow("isn't in a folder");
    await expect(save(url)).resolves.toStrictEqual({
      folder: join(root, "acme/copy"),
      version: 1,
      files: ["index.md"],
    });
  });
});
