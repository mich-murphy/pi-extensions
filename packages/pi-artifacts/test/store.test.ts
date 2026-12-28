import { createHash } from "node:crypto";
import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { openAccounts } from "../server/accounts.ts";
import { openBlobs } from "../server/blobs.ts";
import type { SignedUpload } from "../server/blobs.ts";
import { cleanUp } from "../server/cleanup.ts";
import { DAY_MS, decodeChanges, decodePublishRequest } from "../server/model.ts";
import type { Principal } from "../server/model.ts";
import { openStore } from "../server/store.ts";
import { openTable } from "../server/table.ts";
import { startDatabase, startStorage } from "./local-aws.ts";

const HOUR_MS = 3_600_000;
const SETUP_TIMEOUT_MS = 30_000;
const TABLES = Array.from({ length: 19 }, (_unused, index) => `artifacts-${index}`);
const START = Date.UTC(2027, 0, 1);
const ana: Principal = { id: "ana", role: "member" };
const ben: Principal = { id: "ben", role: "member" };
const admin: Principal = { id: "ada", role: "admin" };

type Files = Readonly<Record<string, string>>;

let database: Awaited<ReturnType<typeof startDatabase>>;
let storage: Awaited<ReturnType<typeof startStorage>>;
let time = START;
let tables = -1;

function now(): number {
  return time;
}

function openAll(storageLimit = 10_000) {
  const table = openTable(database.client, TABLES[tables] ?? "");
  const blobs = openBlobs(storage.client, storage.bucket);

  return {
    store: openStore({ table, blobs, now, storageLimit }),
    accounts: openAccounts({ table, now }),
    clean: async () => cleanUp({ table, blobs, now }),
  };
}

function describeFiles(files: Files) {
  return Object.entries(files).map(([path, text]) => ({
    path,
    type: "text/plain",
    bytes: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("base64"),
  }));
}

function creating(files: Files, visibility = "private") {
  return decodePublishRequest({
    target: { title: "Plan", visibility, lifetimeDays: 30 },
    entry: "index.md",
    notes: "",
    files: describeFiles(files),
  });
}

function updating(
  artifactId: string,
  files: Files,
  replaceAll = false,
  remove: ReadonlyArray<string> = [],
) {
  return decodePublishRequest({
    target: { artifactId, remove, replaceAll },
    entry: "index.md",
    notes: "second",
    files: describeFiles(files),
  });
}

async function send({ headers, url }: SignedUpload, text: string): Promise<number> {
  const response = await fetch(url, { method: "PUT", headers, body: text });

  return response.status;
}

function failTransactions(times: number) {
  let left = times;
  database.client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === "TransactWriteItemsCommand" && left > 0) {
        left -= 1;
        throw new TransactionCanceledException({
          message: "still busy",
          $metadata: {},
          CancellationReasons: [{ Code: "TransactionConflict" }, { Code: "None" }],
        });
      }

      return next(args);
    },
    { name: "conflicts", step: "initialize" },
  );

  return { left: () => left };
}

function beforeNextTransaction(act: () => Promise<void>): void {
  const waiting = [act];
  database.client.middlewareStack.add(
    (next, context) => async (args) => {
      if (context.commandName === "TransactWriteItemsCommand") {
        await waiting.pop()?.();
      }

      return next(args);
    },
    { name: "conflicts", step: "initialize" },
  );
}

function shortenBatches(times: number) {
  let left = times;
  database.client.middlewareStack.add(
    (next, context) => async (args) => {
      const result = await next(args);

      if (context.commandName === "BatchGetItemCommand" && left > 0) {
        left -= 1;
        Object.assign(result.output, {
          Responses: {},
          UnprocessedKeys: "RequestItems" in args.input ? args.input.RequestItems : {},
        });
      }

      return result;
    },
    { name: "short-batches", step: "initialize" },
  );

  return { left: () => left };
}

async function sendAll(uploads: ReadonlyArray<SignedUpload>, files: Files): Promise<void> {
  const statuses = await Promise.all(
    uploads.map(async (upload) => send(upload, files[upload.path] ?? "")),
  );
  expect(new Set(statuses)).toStrictEqual(new Set(uploads.length === 0 ? [] : [200]));
}

async function publish(
  store: ReturnType<typeof openAll>["store"],
  principal: Principal,
  request: ReturnType<typeof creating>,
  files: Files,
) {
  const started = await store.start(principal, request);
  await sendAll(started.uploads, files);

  return { ...started, ...(await store.commit(principal, started.uploadId)) };
}

describe("the artifact store", () => {
  beforeAll(async () => {
    [database, storage] = await Promise.all([startDatabase(), startStorage()]);
    await Promise.all(TABLES.map(async (name) => database.createTable(name)));
  }, SETUP_TIMEOUT_MS);

  beforeEach(() => {
    time = START;
    tables += 1;
    storage.objects.clear();
  });

  afterEach(() => {
    database.client.middlewareStack.remove("conflicts");
    database.client.middlewareStack.remove("short-batches");
  });

  afterAll(async () => {
    await Promise.all([database.stop(), storage.stop()]);
  });

  test("publishes a version only after every file has arrived", async () => {
    const { store } = openAll();
    const files = { "index.md": "# One", "a/b.txt": "b" };
    const { artifactId, uploadId, uploads } = await store.start(ana, creating(files));

    await expect(store.commit(ana, uploadId)).rejects.toThrow("2 files have not been uploaded");
    await expect(store.read(ana, artifactId)).rejects.toThrow("does not exist");

    await sendAll(uploads, files);
    await expect(store.commit(ana, uploadId)).resolves.toStrictEqual({ artifactId, version: 1 });
    await expect(store.read(ana, artifactId)).resolves.toMatchObject({
      owner: "ana",
      version: 1,
      expiresAt: START + 30 * DAY_MS,
    });
    const manifest = await store.readManifest(ana, artifactId);
    expect(manifest.map(({ path }) => path)).toStrictEqual(["index.md", "a/b.txt"]);
  });

  test("accepts each upload link once, and only for the bytes it was signed for", async () => {
    const { store } = openAll();
    const { uploads } = await store.start(ana, creating({ "index.md": "good" }));
    const [upload] = uploads.map((candidate) => async (text: string) => send(candidate, text));

    await expect(upload?.("evil")).resolves.toBe(400);
    await expect(upload?.("good")).resolves.toBe(200);
    await expect(upload?.("good")).resolves.toBe(412);
  });

  test("returns the same version when a commit is repeated", async () => {
    const { store } = openAll();
    const files = { "index.md": "# One" };
    const { artifactId, uploadId, uploads } = await store.start(ana, creating(files));
    await sendAll(uploads, files);
    const receipts = await Promise.all([1, 2, 3].map(async () => store.commit(ana, uploadId)));

    expect(receipts).toStrictEqual(receipts.map(() => ({ artifactId, version: 1 })));
    await expect(store.commit(ana, uploadId)).resolves.toStrictEqual({ artifactId, version: 1 });
    await expect(store.readVersions(ana, artifactId)).resolves.toHaveLength(1);
    await expect(store.commit(ben, uploadId)).rejects.toThrow("This upload does not exist");
  });

  test("lets only one of two commits at the same moment win", async () => {
    const { store } = openAll();
    const files = { "index.md": "1" };
    const { artifactId } = await publish(store, ana, creating(files, "organization"), files);
    const prepareChange = async (principal: Principal, text: string) => {
      const change = { "index.md": text };
      const { uploadId, uploads } = await store.start(principal, updating(artifactId, change));
      await sendAll(uploads, change);

      return uploadId;
    };
    const [first, second] = [await prepareChange(ana, "2"), await prepareChange(ben, "3")];
    beforeNextTransaction(async () => {
      await store.commit(ben, second);
    });

    await expect(store.commit(ana, first)).rejects.toThrow("changed while you published");
    await expect(store.read(ana, artifactId)).resolves.toMatchObject({ version: 2 });
    await expect(store.commit(ana, first)).resolves.toMatchObject({ version: 3 });
  });

  test("uploads only what changed and can keep the other files", async () => {
    const { store } = openAll();
    const files = { "index.md": "# One", "logo.txt": "logo" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    time += DAY_MS;
    const changed = { "index.md": "# Two" };
    const second = await publish(store, ana, updating(artifactId, changed), changed);
    const third = await publish(store, ana, updating(artifactId, changed, true), changed);
    const [kept, dropped, first] = await Promise.all(
      [2, 3, 1].map(async (version) => store.readManifest(ana, artifactId, version)),
    );

    expect(second.uploads.map(({ path }) => path)).toStrictEqual(["index.md"]);
    expect(third.uploads).toStrictEqual([]);
    expect(kept?.map(({ path }) => path)).toStrictEqual(["logo.txt", "index.md"]);
    expect(dropped?.map(({ path }) => path)).toStrictEqual(["index.md"]);
    expect(kept?.[0]?.key).toBe(first?.[1]?.key);
    const versions = await store.readVersions(ana, artifactId);
    expect(versions.map(({ notes, number }) => [number, notes])).toStrictEqual([
      [3, "second"],
      [2, "second"],
      [1, ""],
    ]);
    await expect(store.read(ana, artifactId)).resolves.toMatchObject({
      expiresAt: START + 31 * DAY_MS,
    });
  });

  test("keeps private artifacts to the owner and admins", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files), files);

    await expect(store.read(ben, artifactId)).rejects.toThrow("does not exist");
    await expect(store.start(ben, updating(artifactId, files))).rejects.toThrow("does not exist");
    await expect(store.read(admin, artifactId)).resolves.toMatchObject({ id: artifactId });
    await expect(store.change(admin, artifactId, { visibility: "organization" })).rejects.toThrow(
      "Only the owner can change who sees this",
    );
  });

  test("lets an admin extend and delete a member's private artifact", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    await store.change(admin, artifactId, { lifetimeDays: 365 });

    await expect(store.read(ana, artifactId)).resolves.toMatchObject({
      owner: "ana",
      expiresAt: START + 365 * DAY_MS,
    });
    await store.remove(admin, artifactId);
    await expect(store.read(ana, artifactId)).rejects.toThrow("does not exist");
  });

  test("lists the most recently published first", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const first = await publish(store, ana, creating(files), files);
    time += HOUR_MS;
    const second = await publish(store, ana, creating(files), files);
    const idsInOrder = async () => {
      const { artifacts } = await store.list(ana, {});

      return artifacts.map(({ id }) => id);
    };

    await vi.waitFor(async () => {
      await expect(idsInOrder()).resolves.toStrictEqual([second.artifactId, first.artifactId]);
    });
    time += HOUR_MS;
    const next = { "index.md": "y" };
    await publish(store, ana, updating(first.artifactId, next), next);
    await vi.waitFor(async () => {
      await expect(idsInOrder()).resolves.toStrictEqual([first.artifactId, second.artifactId]);
    });
  });

  test("lets members add versions to a shared artifact but not manage it", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files, "organization"), files);
    const next = { "index.md": "y" };
    await publish(store, ben, updating(artifactId, next), next);
    const [latest] = await store.readVersions(ana, artifactId);

    expect(latest).toMatchObject({ number: 2, publisher: "ben" });
    await expect(store.read(ben, artifactId)).resolves.toMatchObject({ owner: "ana" });
    await expect(store.change(ben, artifactId, { title: "Mine" })).rejects.toThrow(
      "Only the owner",
    );
    await expect(store.remove(ben, artifactId)).rejects.toThrow("Only the owner");
  });

  test("refuses a commit after access is withdrawn or the artifact is deleted", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files, "organization"), files);
    const next = { "index.md": "y" };
    const late = await store.start(ben, updating(artifactId, next));
    const deleted = await store.start(ana, updating(artifactId, next));
    await Promise.all([sendAll(late.uploads, next), sendAll(deleted.uploads, next)]);

    await vi.waitFor(async () => {
      const { artifacts } = await store.list(ben, {});
      expect(artifacts).toMatchObject([{ id: artifactId }]);
    });
    await store.change(ana, artifactId, { visibility: "private" });
    await expect(store.list(ben, {})).resolves.toMatchObject({ artifacts: [] });
    await expect(store.commit(ben, late.uploadId)).rejects.toThrow("does not exist");
    await store.remove(ana, artifactId);
    await expect(store.commit(ana, deleted.uploadId)).rejects.toThrow("does not exist");
    await expect(store.list(ana, {})).resolves.toMatchObject({ artifacts: [] });
  });

  test("changes the title and lifetime, and searches by title", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    time += DAY_MS;
    await store.change(ana, artifactId, decodeChanges({ title: "Budget", lifetimeDays: 365 }));

    await vi.waitFor(async () => {
      const { artifacts } = await store.list(ana, { search: "budg" });
      expect(artifacts).toMatchObject([{ id: artifactId, expiresAt: START + 366 * DAY_MS }]);
    });
    await expect(store.list(ana, { search: "plan" })).resolves.toMatchObject({ artifacts: [] });
    await expect(store.list(ben, {})).resolves.toMatchObject({ artifacts: [] });
    await expect(store.change(ana, artifactId, {})).rejects.toThrow("nothing to change");
  });

  test("hides an expired artifact at once, then deletes it and frees its space", async () => {
    const { clean, store } = openAll(10);
    const files = { "index.md": "12345678" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    await expect(store.start(ana, creating({ "index.md": "abc" }))).rejects.toThrow("is full");

    time += 30 * DAY_MS;
    await expect(store.read(ana, artifactId)).rejects.toThrow("has expired");
    await vi.waitFor(async () => {
      await expect(clean()).resolves.toMatchObject({ expired: 1, deleted: 0 });
    });
    expect(storage.objects.size).toBe(1);

    time += HOUR_MS;
    await vi.waitFor(async () => {
      await expect(clean()).resolves.toMatchObject({ deleted: 1 });
    });
    expect(storage.objects.size).toBe(0);
    await expect(store.start(ana, creating(files))).resolves.toMatchObject({ uploads: [{}] });
  });

  test("clears an abandoned upload and frees its space", async () => {
    const { clean, store } = openAll(10);
    const files = { "index.md": "1234", "a.txt": "5", "b.txt": "6", "c.txt": "7" };
    const { uploadId, uploads } = await store.start(ana, creating(files));
    await sendAll(uploads, files);
    await expect(clean()).resolves.toStrictEqual({ expired: 0, deleted: 0, uploads: 0 });

    time += DAY_MS;
    await vi.waitFor(async () => {
      await expect(clean()).resolves.toMatchObject({ uploads: 1 });
    });
    expect(storage.objects.size).toBe(0);
    await expect(store.commit(ana, uploadId)).rejects.toThrow("This upload does not exist");
    await expect(store.start(ana, creating({ "index.md": "1234567890" }))).resolves.toMatchObject({
      uploads: [{}],
    });
  });

  test("adds each change to the latest version, and the later one wins", async () => {
    const { store } = openAll();
    const files = { "index.md": "1", "both.txt": "1", "old.txt": "1" };
    const { artifactId } = await publish(store, ana, creating(files, "organization"), files);
    const mine = { "both.txt": "ana", "ana.txt": "ana" };
    const theirs = { "both.txt": "ben", "ben.txt": "ben" };
    const [first, second] = await Promise.all([
      store.start(ana, updating(artifactId, mine)),
      store.start(ben, updating(artifactId, theirs, false, ["old.txt"])),
    ]);
    await Promise.all([sendAll(first.uploads, mine), sendAll(second.uploads, theirs)]);
    await store.commit(ana, first.uploadId);
    await expect(store.commit(ben, second.uploadId)).resolves.toMatchObject({ version: 3 });
    const manifest = await store.readManifest(ana, artifactId);
    const hashes = new Map(manifest.map(({ path, sha256 }) => [path, sha256]));

    expect([...hashes.keys()].toSorted()).toStrictEqual([
      "ana.txt",
      "ben.txt",
      "both.txt",
      "index.md",
    ]);
    expect(hashes.get("both.txt")).toBe(createHash("sha256").update("ben").digest("base64"));
    await expect(store.start(ana, updating(artifactId, {}, false, ["index.md"]))).rejects.toThrow(
      "needs a page to open first",
    );
  });

  test("moves anything a removed person still owns to the admin who removed them", async () => {
    const { accounts, clean, store } = openAll();
    await accounts.admit({ ...admin, name: "Ada" });
    await accounts.admit({ ...ben, name: "Ben" });
    await accounts.setAccess(admin, "ben", "removed");
    const files = { "index.md": "late" };
    const { artifactId } = await publish(store, ben, creating(files), files);

    await vi.waitFor(async () => {
      await clean();
      await expect(store.read(admin, artifactId)).resolves.toMatchObject({ owner: "ada" });
    });
  });

  test("gives the original files through short-lived links, to people with access", async () => {
    const { store } = openAll();
    const files = { "index.md": "# One", "a/b.txt": "b" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    const downloads = await store.openDownloads(ana, artifactId);
    const received = await Promise.all(
      downloads.map(async ({ path, url }) => {
        const response = await fetch(url);

        return [path, await response.text()];
      }),
    );
    const limits = downloads.map(({ url }) => {
      const { searchParams } = new URL(url);

      return ["X-Amz-Expires", "response-content-disposition"].map((it) => searchParams.get(it));
    });

    expect(Object.fromEntries(received)).toStrictEqual(files);
    expect(limits).toStrictEqual(downloads.map(() => ["300", "attachment"]));
    await expect(store.openDownloads(ben, artifactId)).rejects.toThrow("does not exist");
    time += 30 * DAY_MS;
    await expect(store.openDownloads(ana, artifactId)).rejects.toThrow("has expired");
  });

  test("lists other people's private artifacts only when an admin asks for them", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const own = await publish(store, ana, creating(files), files);
    const shared = await publish(store, ana, creating(files, "organization"), files);
    const other = await publish(store, ben, creating(files), files);
    const idsFor = async (...request: Parameters<typeof store.list>) => {
      const { artifacts } = await store.list(...request);

      return artifacts.map(({ id }) => id).toSorted();
    };

    await vi.waitFor(async () => {
      await expect(idsFor(admin, { scope: "private" })).resolves.toStrictEqual(
        [own.artifactId, other.artifactId].toSorted(),
      );
      await expect(idsFor(admin, {})).resolves.toStrictEqual([shared.artifactId]);
    });
    await expect(idsFor(ben, {})).resolves.toStrictEqual(
      [shared.artifactId, other.artifactId].toSorted(),
    );
    await expect(idsFor(ben, { scope: "mine" })).resolves.toStrictEqual([other.artifactId]);
    await expect(idsFor(ana, { search: own.artifactId })).resolves.toStrictEqual([own.artifactId]);
    await expect(idsFor(ben, { search: own.artifactId })).resolves.toStrictEqual([]);
    await expect(idsFor(ben, { scope: "private" })).rejects.toThrow("Only an admin");
  });

  test("retries when DynamoDB reports a transaction conflict", async () => {
    const { store } = openAll();
    const conflicts = failTransactions(2);

    await expect(store.start(ana, creating({ "index.md": "x" }))).resolves.toBeDefined();
    expect(conflicts.left()).toBe(0);
  });

  test("asks again for records that DynamoDB leaves out of a page", async () => {
    const { store } = openAll();
    const files = { "index.md": "x" };
    const { artifactId } = await publish(store, ana, creating(files), files);
    const batches = shortenBatches(2);

    await vi.waitFor(async () => {
      const { artifacts } = await store.list(ana, {});
      expect(artifacts).toMatchObject([{ id: artifactId }]);
    });
    expect(batches.left()).toBe(0);
  });

  test("reports a lasting conflict as a failure, not as full storage", async () => {
    const { store } = openAll();
    failTransactions(100);

    await expect(store.start(ana, creating({ "index.md": "x" }))).rejects.toThrow("still busy");
  });
});

describe("artifact requests", () => {
  test.each([
    ["a parent folder", { path: "../x" }],
    ["a parent folder after a line separator", { path: "a\u2028/../x" }],
    ["a hidden file", { path: "a/.env" }],
    ["a hidden folder", { path: ".git/config" }],
    ["an absolute path", { path: "/x" }],
    ["an empty segment", { path: "a//x" }],
    ["a control character", { path: "a\u0000" }],
    ["a bad checksum", { sha256: "x" }],
    ["a header in the type", { type: "text/plain\r\nx: y" }],
    ["a file over the limit", { bytes: 50 * 1024 * 1024 + 1 }],
  ])("refuses %s", (_name, change) => {
    const [file] = describeFiles({ "index.md": "x" });

    expect(() =>
      decodePublishRequest({
        target: { title: "Plan", visibility: "private", lifetimeDays: 30 },
        entry: "index.md",
        notes: "",
        files: [{ ...file, ...change }],
      }),
    ).toThrow(`["files"][0]["${Object.keys(change).join()}"]`);
  });

  test("refuses a title that can disguise itself", () => {
    expect(() => decodeChanges({ title: "a\u202Egnp.exe" })).toThrow('["title"]');
    expect(decodeChanges({ title: "Año 計画 👩‍💻" })).toStrictEqual({ title: "Año 計画 👩‍💻" });
  });

  test("has no public visibility and no lifetime over a year", () => {
    expect(() => decodeChanges({ visibility: "public" })).toThrow('["visibility"]');
    expect(() => decodeChanges({ lifetimeDays: 366 })).toThrow('["lifetimeDays"]');
  });
});
