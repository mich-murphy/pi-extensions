import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { executableDigest, setupPaths } from "../../onboarding/backend.js";
import type { SetupBackend } from "../../onboarding/backend.js";
import { dialogs } from "../../onboarding/menu/dialogs.ts";
import type { Flow, Progress } from "../../onboarding/menu/forms.js";
import type { Outcome, Step } from "../../onboarding/menu/progress.js";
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

const failProgress: Progress = () => assert.fail("work started without consent");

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

export async function drive(
  flow: Flow | undefined,
  choices: ReadonlyArray<string | undefined> = [],
  progress = failProgress,
) {
  assert(flow !== undefined, "No dialog for the requested action");
  const prompts: Array<{ readonly title: string; readonly choices: ReadonlyArray<string> }> = [];
  const inputs: Array<string> = [];
  let next = 0;
  const acted = await flow(
    dialogs({
      input: async (title) => {
        inputs.push(title);
        return choices[next++];
      },
      select: async (title, options) => {
        prompts.push({ title, choices: options });
        if (options.includes("Next page")) {
          return "Next page";
        }
        const answer = choices[next++];
        assert(
          answer === undefined || options.includes(answer),
          `Cannot answer ${answer ?? ""} in ${title}: ${options.join("; ")}`,
        );
        return answer;
      },
    }),
    progress,
  );
  assert(next >= choices.length, `Unanswered dialog steps: ${choices.slice(next).join("; ")}`);
  return { acted, prompts, inputs };
}

export function reviewText(prompts: Awaited<ReturnType<typeof drive>>["prompts"]): string {
  return prompts.flatMap(({ title }) => title.split("\n").slice(1)).join("\n");
}

export async function setupReport(route: SetupRoute): Promise<string> {
  const { prompts } = await drive(route.open);
  return reviewText(prompts);
}

export async function approve(
  flow: Flow | undefined,
  label: string,
  step: Step = ignore,
  before: ReadonlyArray<string> = [],
): Promise<Outcome> {
  let result: Outcome | undefined;
  const { acted } = await drive(
    flow,
    [...before, ...(label === "Apply" ? ["Apply: Ready"] : []), label],
    async (action, _title, work) => {
      expect(action).toBe(label);
      result = await work(step);
      return true;
    },
  );
  assert(acted && result !== undefined, `Work did not run: ${label}`);
  return result;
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
