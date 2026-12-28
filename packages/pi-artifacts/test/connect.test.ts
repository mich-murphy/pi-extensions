import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { connectPi } from "../connect.ts";
import { openService } from "../service.ts";
import { openTokens } from "../tokens.ts";
import { startService } from "./local-service.ts";

const SETUP_TIMEOUT_MS = 30_000;
const ana = { id: "ana", name: "Ana", role: "member" } as const;
const ben = { id: "ben", name: "Ben", role: "member" } as const;
const SETTINGS = { title: "Plan", visibility: "private", lifetimeDays: 30 } as const;

let service: Awaited<ReturnType<typeof startService>>;
let root = "";

function file(path: string, text: string) {
  return { path, type: "text/plain; charset=utf-8", bytes: new TextEncoder().encode(text) };
}

async function connectAs(person: typeof ana | typeof ben) {
  return openService(service.url, await connectPi(service.url, await service.approveAs(person)));
}

describe("connecting Pi to an artifacts service", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "pi-artifacts-connect-"));
    service = await startService();
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("signs in, publishes, changes and deletes", async () => {
    const client = await connectAs(ana);
    const files = [file("index.md", "# One"), file("a b/é.txt", "deep")];
    const { artifactId, version } = await client.publish({
      target: SETTINGS,
      entry: "index.md",
      notes: "",
      files,
    });
    expect(version).toBe(1);

    await client.publish({
      target: { artifactId, remove: [], replaceAll: false },
      entry: "index.md",
      notes: "second",
      files: [file("index.md", "# Two")],
    });
    const versions = await client.readVersions(artifactId);
    expect(versions.map(({ files: count, notes, number }) => [number, notes, count])).toStrictEqual(
      [
        [2, "second", 2],
        [1, "", 2],
      ],
    );
    await expect(client.change(artifactId, { title: "Budget" })).resolves.toMatchObject({
      title: "Budget",
      version: 2,
    });
    const other = await connectAs(ben);
    await expect(other.read(artifactId)).rejects.toThrow("does not exist, or it has expired");
    await client.remove(artifactId);
    await expect(client.read(artifactId)).rejects.toThrow("does not exist");
    await expect(client.list({ search: "budget" })).resolves.toMatchObject({ artifacts: [] });
  });

  test("repeats a commit that failed without adding a version", async () => {
    const client = await connectAs(ana);
    service.failOnce("/commit");
    const { artifactId } = await client.publish({
      target: SETTINGS,
      entry: "index.md",
      notes: "",
      files: [file("index.md", "x")],
    });

    await expect(client.readVersions(artifactId)).resolves.toHaveLength(1);
  });

  test("says when the sign-in has ended", async () => {
    const client = openService(service.url, "x".repeat(43));

    await expect(client.list({})).rejects.toThrow("sign-in has ended");
  });

  test("ignores callbacks that Pi did not ask for", async () => {
    const approve = await service.approveAs(ana);
    const statuses: Array<number> = [];
    const token = await connectPi(service.url, async (page) => {
      const { searchParams } = new URL(page);
      const callback = `http://127.0.0.1:${searchParams.get("port")}/callback`;
      const code = "c".repeat(43);

      for (const [target, init] of [
        [`${callback}?code=${code}&state=${"s".repeat(43)}`, {}],
        [`${callback}?code=short&state=${searchParams.get("state")}`, {}],
        [`${callback}/other?code=${code}&state=${searchParams.get("state")}`, {}],
        [`${callback}?code=${code}&state=${searchParams.get("state")}`, { method: "POST" }],
      ] as const) {
        const { status } = await fetch(target, init);
        statuses.push(status);
      }

      await approve(page);
    });

    expect(statuses).toStrictEqual([400, 400, 400, 400]);
    expect(token).toMatch(/^[\w-]{43}$/u);
  });

  test("stops waiting when sign-in is cancelled or the browser can't open", async () => {
    const controller = new AbortController();
    const waiting = connectPi(
      service.url,
      async () => {
        controller.abort();
      },
      controller.signal,
    );

    await expect(waiting).rejects.toThrow("Sign-in was cancelled");
    await expect(
      connectPi(service.url, async () => {
        throw new Error("no browser");
      }),
    ).rejects.toThrow("no browser");
  });

  test("keeps one private token file for each service", async () => {
    const directory = join(root, "tokens");
    const tokens = openTokens(directory);
    const [one, two] = ["https://one.example", "https://two.example"];
    await expect(tokens.read(one)).resolves.toBeUndefined();
    await Promise.all([tokens.write(one, "a".repeat(43)), tokens.write(two, "b".repeat(43))]);
    const names = readdirSync(directory);

    await expect(tokens.read(one)).resolves.toBe("a".repeat(43));
    expect(names).toHaveLength(2);
    expect(names.map((name) => statSync(join(directory, name)).mode & 0o777)).toStrictEqual([
      0o600, 0o600,
    ]);
    writeFileSync(join(directory, String(names[0])), "broken\nvalue");
    await expect(tokens.read(one)).resolves.toBeUndefined();
    await tokens.remove(two);
    await expect(tokens.read(two)).resolves.toBeUndefined();
  });
});
