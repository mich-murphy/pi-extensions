import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { errnoCode } from "../shared/errno.ts";
import { place, resolvePath } from "./destinations.ts";
import type { Destination } from "./destinations.ts";
import type { PublishFile } from "./service.ts";
import type { SignIn } from "./sign-in.ts";
import { isPrivateName } from "./snapshot.ts";

export type DownloadOptions = {
  readonly id: string;
  readonly version?: number;
  readonly folder: string;
};

export type DownloadContext = {
  readonly cwd: string;
  readonly home: string;
  readonly destinations: ReadonlyArray<Destination>;
  readonly signIn: SignIn;
  readonly ui: Parameters<SignIn>[1];
  readonly signal: AbortSignal | undefined;
};

type SavedFile = Pick<PublishFile, "path" | "bytes">;

function isSafePath(path: string): boolean {
  return (
    !/[\\\p{Cc}]/u.test(path) &&
    path
      .split("/")
      .map((name) => name.replaceAll(/\p{Cf}/gu, "").toLowerCase())
      .every((name) => name !== "" && !isPrivateName(name))
  );
}

function wouldGitRunItsConfig(paths: ReadonlyArray<string>): boolean {
  const names = paths.map((path) => path.toLowerCase());

  return names.some((name) => {
    const folder = /^(?<folder>(?:.*\/)?)head$/su.exec(name)?.groups?.folder;

    return (
      folder !== undefined &&
      ["objects/", "refs/"].every((part) => names.some((it) => it.startsWith(`${folder}${part}`)))
    );
  });
}

function checkPaths(paths: ReadonlyArray<string>): void {
  const unsafe = paths.find((path) => !isSafePath(path));

  if (unsafe !== undefined) {
    throw new Error(`Nothing was saved, because ${JSON.stringify(unsafe)} isn't a safe file name.`);
  }

  if (wouldGitRunItsConfig(paths)) {
    throw new Error(
      "Nothing was saved, because Git could run commands from a repository inside the artifact.",
    );
  }
}

async function createFolder(folder: string): Promise<void> {
  try {
    await mkdir(folder);
  } catch (error) {
    throw errnoCode(error) === "EEXIST"
      ? new Error(`${folder} already exists. Choose a new folder.`)
      : error;
  }
}

async function saveFiles(folder: string, files: ReadonlyArray<SavedFile>): Promise<void> {
  await createFolder(folder);

  const results = await Promise.allSettled(
    files.map(async ({ bytes, path }) => {
      const target = join(folder, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: "wx" });
    }),
  );
  const failed = results.find((result) => result.status === "rejected");

  if (failed !== undefined) {
    await rm(folder, { recursive: true, force: true });
    throw failed.reason;
  }
}

export async function download(options: DownloadOptions, context: DownloadContext) {
  const { cwd, destinations, home, signIn, signal, ui } = context;
  const named = resolvePath(options.folder, cwd, home);
  const { base, destination, path: parent } = await place(dirname(named), destinations, home);
  const folder = join(parent, basename(named));

  if (
    relative(base, folder)
      .split(sep)
      .some((name) => isPrivateName(name.toLowerCase()))
  ) {
    throw new Error(`${folder} is hidden or in node_modules, so Pi won't save files there.`);
  }

  const service = await signIn(destination, ui, signal);
  const { version: latest } = await service.read(options.id, signal);
  const version = options.version ?? latest;
  const listing = await service.readFiles(options.id, version, signal);
  checkPaths(listing.files.map(({ path }) => path));
  const files = await service.download(options.id, version, signal);
  const paths = files.map(({ path }) => path);
  checkPaths(paths);
  await saveFiles(folder, files);

  return { folder, version, files: paths };
}
