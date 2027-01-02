import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { executableDigest, setupPaths } from "../../onboarding/backend.js";
import type { SetupBackend } from "../../onboarding/backend.js";
import type { Progress } from "../../onboarding/menu/forms.js";
import type { Screen } from "../../onboarding/menu/model.js";
import type { Outcome } from "../../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { ActivatePlan, SetupRoute } from "../../onboarding/route.js";
import { gatewayStub, sandbox, seedManaged } from "./support.js";

export const versionCall = ["--version", "--json"];

export const localCaps = [
  "managed-on-demand-v1",
  "setup-lock-v1",
  "config-generation-v1",
  "gateway-control-v1",
];

export const noPin = { catalog: { nix: null, native: null } };

export const ignore = () => undefined;

export const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export const listing = async (path: string) => {
  const names = await readdir(path, { recursive: true });
  return names.join("\n");
};

export const privateFile = async (path: string, bytes: string | Buffer) =>
  writeFile(path, bytes, { mode: 0o600 });

export const unexpected = async (): Promise<never> => {
  throw new Error("unexpected acquisition or activation");
};

export const backend = () => ({ acquire: vi.fn<SetupBackend["acquire"]>(unexpected) });

export const neverActivate = () => vi.fn<ActivatePlan>(unexpected);

export const failProgress: Progress = () => assert.fail("work started without consent");

export function matcher(value: unknown): object {
  assert(typeof value === "object" && value !== null);
  return value;
}

export function contains(text: string) {
  return matcher(expect.stringContaining(text));
}

export function matches(pattern: RegExp) {
  return matcher(expect.stringMatching(pattern));
}

export type Tree =
  | { mode: bigint; entries: Array<[string, Tree]> }
  | { mode: bigint; ino: bigint; mtimeNs: bigint; bytes: Buffer | string | undefined }
  | undefined;

export async function tree(path: string): Promise<Tree> {
  const stat = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
    return undefined;
  });
  if (stat === undefined) {
    return undefined;
  }
  const { mode, ino, mtimeNs } = stat;
  if (stat.isDirectory()) {
    const names = await readdir(path);
    return {
      mode,
      entries: await Promise.all(
        names.toSorted().map(async (name) => [name, await tree(join(path, name))]),
      ),
    };
  }
  let bytes: Buffer | string | undefined;
  if (stat.isSymbolicLink()) {
    bytes = await readlink(path);
  } else if (stat.isFile()) {
    bytes = await readFile(path);
  }
  return { mode, ino, mtimeNs, bytes };
}

export const modeOf = async (path: string) => {
  const info = await lstat(path);
  return info.mode & 0o777;
};

export async function unchanged(root: string, run: () => Promise<void>): Promise<void> {
  const before = await tree(root);
  await run();
  await expect(tree(root)).resolves.toStrictEqual(before);
}

export const lockCall = (paths: ReturnType<typeof setupPaths>) => ["--setup-lock", paths.lock];

export const pairing = '{"public":"legacy certificate pairing"}';

export const extras = (paths: ReturnType<typeof setupPaths>) => ({
  pairing: join(paths.directory, "pairing.json"),
  repair: join(paths.directory, "repair.json"),
  reset: join(paths.directory, "reset.json"),
  floor: join(paths.directory, "credential-floor"),
});

export async function cacheOnly(settings?: Parameters<typeof gatewayStub>[1]) {
  const box = await sandbox();
  const old = await gatewayStub(box, settings);
  const paths = setupPaths(box.agentDir);
  await mkdir(paths.directory, { recursive: true, mode: 0o700 });
  const descriptor = { executable: old.executable, sha256: await executableDigest(old.executable) };
  const bytes = ` ${json(descriptor)}`;
  await privateFile(paths.installed, bytes);
  return {
    box,
    old,
    paths,
    descriptor,
    bytes,
    plan: localPlan(defaultChoices("desk"), paths.socket),
  };
}

export async function setUp(
  options: {
    legacyPairing?: boolean;
    settings?: Parameters<typeof gatewayStub>[1];
    serial?: number;
  } = {},
) {
  const box = await sandbox();
  const old = await gatewayStub(box, options.settings);
  const { socket } = setupPaths(box.agentDir);
  const plan = localPlan(
    defaultChoices(options.serial === undefined ? "desk" : `host-${options.serial}`),
    socket,
  );
  const seeded = await seedManaged(box, old.executable, {
    plan,
    ...(options.legacyPairing === true ? { pairing } : null),
  });
  await privateFile(seeded.paths.lock, "");
  return { box, old, ...seeded, ...extras(seeded.paths) };
}

export function setupReport(route: SetupRoute): string {
  const view = route.screen?.(failProgress);
  assert(view?.kind === "report", "Expected a read-only setup report");
  return view.lines().join("\n");
}

export function rows(screen: Screen | undefined) {
  if (screen?.kind !== "list") {
    throw new Error("Expected settings form");
  }
  return screen.rows();
}

export async function approve(screen: ((progress: Progress) => Screen) | undefined, label: string) {
  assert(screen, `No form for ${label}`);
  const work = Promise.withResolvers<Outcome>();
  const row = rows(
    screen((_title, _steps, run) => {
      void run(ignore).then(work.resolve, work.reject);
    }),
  ).find((item) => item.label === label);
  expect(row?.value).toBe("Ready");
  if (row?.activation.kind !== "consent") {
    throw new Error(`Cannot approve ${label}`);
  }
  row.activation.run();
  return work.promise;
}

export async function substitute(path: string) {
  const marker = `${path}.ran`;
  const script = '#!/bin/sh\nprintf ran > "$0.ran"\n';
  await writeFile(path, script);
  return { marker, script };
}

export type Paths = ReturnType<typeof setupPaths>;

export type Plan = ReturnType<typeof localPlan>;

export type Stub = Awaited<ReturnType<typeof gatewayStub>>;

export type Box = Awaited<ReturnType<typeof sandbox>>;

export const safeVersionCalls = (probed: boolean, count = 1) =>
  probed ? Array.from({ length: count }, () => versionCall) : [];

export const projection = (
  paths: Paths,
  path: "adapter" | "gateway" | "metadata" | "pairing" | "reset" | "prepared" | "journal",
) => {
  if (path === "pairing" || path === "reset") {
    return extras(paths)[path];
  }
  return paths[path];
};

export const isDirectorySnapshot = (value: Tree) => value !== undefined && "entries" in value;

export const isFileSnapshot = (value: Tree) => value !== undefined && "ino" in value;
