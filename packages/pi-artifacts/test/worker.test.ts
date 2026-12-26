import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createClient } from "../client.ts";
import { handle, RETENTION_DAYS, STORAGE_PREFIX } from "../worker/handler.ts";
import { startWorker, textBundle } from "./local-worker.ts";

const DAY_MS = 86_400_000;

let worker: Awaited<ReturnType<typeof startWorker>>;
let client: ReturnType<typeof createClient>;

async function open(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${worker.config.url}${path}`, init);
}

async function openLater(path: string, afterMs: number): Promise<Response> {
  return handle(
    new Request(`${worker.config.url}${path}`, {
      headers: { authorization: `Bearer ${worker.config.token}` },
    }),
    worker.environment,
    Date.now() + afterMs,
  );
}

describe.each(["workerd", "node"] as const)("artifacts Worker in %s", (host) => {
  beforeAll(async () => {
    worker = await startWorker(host);
    client = createClient(worker.config);
  });

  afterAll(async () => {
    await worker.stop();
  });

  test("serves a published folder at one link", async () => {
    const { id } = await client.publish(
      textBundle({ "index.html": "<h1>Hi</h1>", "a b/é#?.txt": "nested" }),
      {},
    );

    const page = await open(`/a/${id}/`);
    await expect(page.text()).resolves.toBe("<h1>Hi</h1>");
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const nested = await open(`/a/${id}/a%20b/${encodeURIComponent("é#?.txt")}`);
    await expect(nested.text()).resolves.toBe("nested");
    const bare = await open(`/a/${id}`, { redirect: "manual" });
    expect(bare.status).toBe(308);
    expect(bare.headers.get("location")).toBe(`/a/${id}/`);
  });

  test("keeps earlier versions when publishing again", async () => {
    const first = await client.publish(textBundle({ "index.html": "one" }), { title: "Plan" });
    const second = await client.publish(textBundle({ "index.html": "two" }), { id: first.id });

    expect(second).toMatchObject({ id: first.id, version: 2, title: "Plan" });
    const texts = await Promise.all(
      [`/a/${first.id}/`, `/v/${first.id}/1/`, `/v/${first.id}/2/`].map(async (path) => {
        const response = await open(path);

        return response.text();
      }),
    );
    expect(texts).toStrictEqual(["two", "one", "two"]);
    const versions = await client.versions(first.id);
    expect(versions.map(({ version }) => version)).toStrictEqual([2, 1]);
    const missing = await open(`/v/${first.id}/3/`);
    expect(missing.status).toBe(404);
  });

  test("numbers versions without a gap when publishes overlap", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "one" }), {});
    const overlapping = await Promise.all(
      ["two", "three"].map(async (text) =>
        client.publish(textBundle({ "index.html": text }), { id }),
      ),
    );

    expect(
      overlapping.map(({ version }) => version).toSorted((left, right) => left - right),
    ).toStrictEqual([2, 3]);
  });

  test("stops serving and listing an artifact when its 30 days end", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "old" }), {});

    const before = await openLater(`/a/${id}/`, RETENTION_DAYS * DAY_MS - 60_000);
    const after = await openLater(`/a/${id}/`, RETENTION_DAYS * DAY_MS);
    const old = await openLater(`/v/${id}/1/`, RETENTION_DAYS * DAY_MS);

    expect([before.status, after.status, old.status]).toStrictEqual([200, 404, 404]);
    const listedBefore = await openLater("/api/artifacts", RETENTION_DAYS * DAY_MS - 60_000);
    const listedAfter = await openLater("/api/artifacts", RETENTION_DAYS * DAY_MS);
    await expect(listedBefore.text()).resolves.toContain(id);
    await expect(listedAfter.text()).resolves.not.toContain(id);
  });

  test("keeps every object under the prefix that the cleanup rule covers", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "x" }), {});
    const escape = await open(`/api/files/${id}/${"u".repeat(22)}/..%2F..%2F..%2F..%2Fescape.txt`, {
      method: "PUT",
      headers: { authorization: `Bearer ${worker.config.token}` },
      body: "y",
    });
    const keys = await worker.keys();

    expect(escape.status).toBe(201);
    expect(keys.filter((key) => key.endsWith("escape.txt"))).toHaveLength(1);
    expect(keys.filter((key) => !key.startsWith(STORAGE_PREFIX))).toStrictEqual([]);
  });

  test("deletes every version and file", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "one", "b.txt": "b" }), {});
    await client.publish(textBundle({ "index.html": "two" }), { id });
    await client.remove(id);

    const page = await open(`/a/${id}/`);
    const keys = await worker.keys();
    const listed = await client.list();
    expect(page.status).toBe(404);
    expect(keys.filter((key) => key.includes(id))).toStrictEqual([]);
    expect(listed.map((artifact) => artifact.id)).not.toContain(id);
    await expect(client.publish(textBundle({ "index.html": "three" }), { id })).rejects.toThrow(
      "does not exist, or it has expired",
    );
  });

  test("isolates published pages from each other and from cookies", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "x" }), {});
    const { headers } = await open(`/a/${id}/`);

    expect(headers.get("content-security-policy")).toMatch(/^sandbox /u);
    expect(headers.get("content-security-policy")).not.toContain("allow-same-origin");
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    expect(headers.get("x-robots-tag")).toBe("noindex");
  });

  test("answers an unchanged file without sending it again", async () => {
    const { id } = await client.publish(textBundle({ "index.html": "x" }), {});
    const first = await open(`/a/${id}/`);
    const etag = String(first.headers.get("etag"));
    const again = await open(`/a/${id}/`, { headers: { "if-none-match": etag } });

    expect(etag).toMatch(/^"\w+"$/u);
    expect(again.status).toBe(304);
  });

  test("lists long and non-ASCII titles", async () => {
    const title = `${"漢".repeat(400)}\uD800`;
    const { id } = await client.publish(textBundle({ "index.html": "x" }), { title });
    const listed = await client.list();

    expect(listed.find((artifact) => artifact.id === id)?.title).toBe("漢".repeat(200));
  });

  test.each([
    ["GET", "/api/artifacts"],
    ["DELETE", "/api/artifacts/aaaaaaaaaaaaaaaaaaaaaa"],
    ["PUT", "/api/files/aaaaaaaaaaaaaaaaaaaaaa/aaaaaaaaaaaaaaaaaaaaaa/x.txt"],
  ])("refuses %s %s without the right token", async (method, path) => {
    const missing = await open(path, { method });
    const wrong = await open(path, { method, headers: { authorization: "Bearer wrong" } });

    expect([missing.status, wrong.status]).toStrictEqual([401, 401]);
  });

  test.each([
    ["GET", "/", 404],
    ["GET", "/a/short/", 404],
    ["GET", "/a/aaaaaaaaaaaaaaaaaaaaaa/%E0%A4%A", 404],
    ["GET", "/v/aaaaaaaaaaaaaaaaaaaaaa/0/", 404],
    ["POST", "/a/aaaaaaaaaaaaaaaaaaaaaa/", 405],
  ])("answers %s %s with %i", async (method, path, status) => {
    const response = await open(path, { method });

    expect(response.status).toBe(status);
  });

  test.each([
    ["POST", "artifacts/aaaaaaaaaaaaaaaaaaaaaa", "{}", 400],
    ["POST", "artifacts/aaaaaaaaaaaaaaaaaaaaaa", "not json", 400],
    ["GET", "artifacts/short", null, 400],
    ["PATCH", "artifacts/aaaaaaaaaaaaaaaaaaaaaa", "{}", 405],
    ["POST", "artifacts", "{}", 405],
    ["PUT", "files/short/x", "x", 400],
    ["GET", "other", null, 404],
  ])("rejects a malformed %s to %s with %s", async (method, path, body, status) => {
    const response = await open(`/api/${path}`, {
      method,
      headers: { authorization: `Bearer ${worker.config.token}` },
      body,
    });

    expect(response.status).toBe(status);
  });
});
