import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

export const target = new Map([
  ["darwin/arm64", "aarch64-apple-darwin"],
  ["linux/arm64", "aarch64-unknown-linux-gnu"],
  ["linux/x64", "x86_64-unknown-linux-gnu"],
]).get(`${process.platform}/${process.arch}`);
const fixtureText = "authenticated native fixture bytes";
const extractedText = JSON.stringify({
  binarySha256: createHash("sha256").update(fixtureText).digest("hex"),
});
export const foreignText = "foreign record\n";
export async function owned(runner: string) {
  await mkdir(runner, { mode: 0o700 });
  const root = await mkdtemp(join(runner, "gateway-nix-"));
  const { dev, ino } = await lstat(root, { bigint: true });
  const uid = process.getuid?.();
  assert(uid !== undefined);
  const identity = { root, uid, dev: String(dev), ino: String(ino), nonce: "a".repeat(32) };
  const marker = join(root, "owner.json");
  const record = join(runner, "run.json");
  const recordData = {
    ...identity,
    status: "acquired",
    executable: join(runner, "not-in-store"),
    binarySha256: "b".repeat(64),
  };
  const consumer = join(runner, "consumer");
  const fixture = join(consumer, "pi-gateway");
  const extracted = join(runner, "extracted.json");
  await mkdir(consumer, { mode: 0o700 });
  await Promise.all([
    writeFile(marker, JSON.stringify(identity), { mode: 0o400 }),
    writeFile(record, JSON.stringify(recordData), { mode: 0o600 }),
    writeFile(extracted, extractedText, { mode: 0o600 }),
    writeFile(fixture, fixtureText, { mode: 0o500 }),
  ]);
  return { runner, root, record, recordData, identity, marker, consumer, fixture, extracted };
}

export type Run = Awaited<ReturnType<typeof owned>>;
export function installArgs(run: Run, fixture = run.fixture) {
  return ["--record", run.record, "--extracted", run.extracted, "--fixture", fixture];
}

export async function fingerprint(path: string) {
  const stat = await lstat(path, { bigint: true });
  return {
    ino: stat.ino,
    mtime: stat.mtimeNs,
    size: stat.size,
    mode: stat.mode,
    bytes: stat.isFile() ? await readFile(path, "utf8") : undefined,
    link: stat.isSymbolicLink() ? await readlink(path) : undefined,
    fifo: stat.isFIFO(),
  };
}

export async function inventory(paths: ReadonlyArray<string>) {
  return Promise.all(paths.map(async (path) => fingerprint(path)));
}

export type CliResult = { code: number | string | null; stdout: string; stderr: string };

export function expectRefusal(result: CliResult, message: string) {
  expect(result).toMatchObject({ code: 1, stdout: "", stderr: `verify-gateway-nix: ${message}\n` });
}

export function ownedPaths(run: Run) {
  return [run.root, run.record, run.marker, run.fixture, run.extracted];
}

export async function expectCleanup(
  result: CliResult,
  run: Run,
  before: Awaited<ReturnType<typeof inventory>>,
) {
  expect(result).toMatchObject({
    code: 0,
    stdout: `{\n  "removed": ${JSON.stringify(run.root)}\n}\n`,
    stderr: "",
  });
  await expect(lstat(run.root)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(inventory([run.record, run.fixture, run.extracted])).resolves.toStrictEqual(before);
}

export async function expectPrepareRefusal(
  result: CliResult,
  runner: string,
  out: string,
  oldNames: ReadonlyArray<string>,
) {
  const names = await readdir(runner);
  const added = names.filter((entry) => !oldNames.includes(entry));
  expect(added).toHaveLength(1);
  const [name] = added;
  assert(name !== undefined);
  expect(name).toMatch(/^gateway-nix-[a-zA-Z0-9]{6}$/u);
  const root = join(runner, name);
  expectRefusal(
    result,
    `Cannot exclusively create record ${out}; owned Nix root ${root} retained\n  caused by: EEXIST: file already exists, open '${out}'`,
  );
  await expect(readdir(root)).resolves.toStrictEqual(["owner.json"]);
  const stat = await lstat(root, { bigint: true });
  expect(stat.mode & 0o777n).toBe(0o700n);
  const marker = join(root, "owner.json");
  await expect(fingerprint(marker)).resolves.toMatchObject({ mode: 0o10_0000n | 0o400n });
  const validNonce: unknown = expect.stringMatching(/^[0-9a-f]{32}$/u);
  expect(JSON.parse(await readFile(marker, "utf8"))).toStrictEqual({
    root,
    dev: String(stat.dev),
    ino: String(stat.ino),
    uid: process.getuid?.(),
    nonce: validNonce,
  });
}
