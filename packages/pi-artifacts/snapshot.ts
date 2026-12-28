import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import type { ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";
import type { Placement } from "./destinations.ts";

const MAX_FILES = 500;
const MAX_BYTES = 50 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10_000;

export type Exec = (
  command: string,
  args: Array<string>,
  options?: ExecOptions,
) => Promise<ExecResult>;

export type SnapshotFile = {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
};

export type Snapshot = {
  readonly folder: boolean;
  readonly files: ReadonlyArray<SnapshotFile>;
  readonly skipped: ReadonlyArray<string>;
  readonly ignoredByGit: boolean;
};

type Walk = { readonly found: Array<string>; readonly skipped: Array<string> };

export function isPrivateName(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

async function walk(root: string, directory: string, result: Walk): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });

  if (directory !== root && entries.some(({ name }) => name === ".git")) {
    result.skipped.push(directory);

    return;
  }

  await Promise.all(
    entries.map(async (entry) => {
      const absolute = join(directory, entry.name);

      if (isPrivateName(entry.name)) {
        result.skipped.push(absolute);
      } else if (entry.isDirectory()) {
        await walk(root, absolute, result);
      } else {
        const { nlink } = await lstat(absolute);
        const list = entry.isFile() && nlink === 1 ? result.found : result.skipped;
        list.push(absolute);
      }
    }),
  );
}

async function readRegularFile(absolute: string): Promise<Uint8Array<ArrayBuffer>> {
  const handle = await open(
    absolute,
    constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK,
  );

  try {
    const info = await handle.stat();

    if (!info.isFile() || info.nlink !== 1) {
      throw new Error(`${absolute} is not a regular file, or another hard link points to it.`);
    }

    if (info.size > MAX_BYTES) {
      throw new Error(`${absolute} is too large. The limit is ${MAX_BYTES / 1024 / 1024} MB.`);
    }

    const bytes = await handle.readFile();

    if ((await realpath(absolute)) !== absolute || bytes.byteLength !== info.size) {
      throw new Error(`${absolute} changed while Pi was reading it. Try again.`);
    }

    return bytes;
  } finally {
    await handle.close();
  }
}

async function runGit(repository: string, args: ReadonlyArray<string>, exec: Exec) {
  const result = await exec("git", ["-c", "core.fsmonitor=false", "-C", repository, ...args], {
    timeout: GIT_TIMEOUT_MS,
  });

  if (result.killed || result.truncated || result.code > 1) {
    throw new Error(`Git could not say which files it ignores. ${result.stderr.trim()}`);
  }

  return result;
}

async function isIgnored(repository: string, path: string, exec: Exec): Promise<boolean> {
  const { code } = await runGit(repository, ["check-ignore", "--quiet", "--", path], exec);

  return code === 0;
}

async function findIgnored(
  repository: string,
  paths: ReadonlyArray<string>,
  exec: Exec,
): Promise<ReadonlySet<string>> {
  const { code, stderr, stdout } = await runGit(
    repository,
    [
      "--literal-pathspecs",
      "ls-files",
      "-z",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--",
      ...paths,
    ],
    exec,
  );

  if (code !== 0) {
    throw new Error(`Git could not say which files it ignores. ${stderr.trim()}`);
  }

  return new Set(
    stdout
      .split("\0")
      .filter((path) => path !== "")
      .map((path) => join(repository, path)),
  );
}

function checkCount(paths: ReadonlyArray<string>): void {
  if (paths.length > MAX_FILES) {
    throw new Error(`That folder has ${paths.length} files. The limit is ${MAX_FILES}.`);
  }
}

function checkNames(paths: ReadonlyArray<string>): void {
  const unusable = paths.find((path) => /[\\\p{Cc}]/u.test(path));

  if (unusable !== undefined) {
    throw new Error(
      `${JSON.stringify(unusable)} has a backslash or control character in its name. Rename it first.`,
    );
  }
}

export async function takeSnapshot(
  named: string,
  placement: Placement,
  exec: Exec,
): Promise<Snapshot> {
  const { base, path, repository } = placement;
  const info = await lstat(named);

  if (info.isSymbolicLink()) {
    throw new Error(`${named} is a symbolic link. Publish the file it points to instead.`);
  }

  if (
    relative(base, path)
      .split(sep)
      .some((name) => isPrivateName(name))
  ) {
    throw new Error(`${path} is hidden or in node_modules, so Pi won't publish it.`);
  }

  const folder = info.isDirectory();
  const result: Walk = { found: [], skipped: [] };

  if (folder) {
    await walk(path, path, result);
  } else {
    result.found.push(path);
  }

  checkCount(result.found);
  const ignoredByGit =
    repository !== undefined && path !== repository && (await isIgnored(repository, path, exec));
  const ignored =
    repository === undefined || !folder || ignoredByGit || result.found.length === 0
      ? new Set<string>()
      : await findIgnored(repository, result.found, exec);
  const kept = result.found
    .filter((absolute) => !ignored.has(absolute))
    .toSorted((left, right) => left.localeCompare(right));
  const top = folder ? path : dirname(path);
  const publicPath = (absolute: string): string => relative(top, absolute).split(sep).join("/");
  checkNames(kept.map((absolute) => publicPath(absolute)));
  const files = await Promise.all(
    kept.map(async (absolute) => ({
      path: folder ? publicPath(absolute) : basename(path),
      bytes: await readRegularFile(absolute),
    })),
  );
  let total = 0;

  for (const { bytes } of files) {
    total += bytes.byteLength;
  }

  if (total > MAX_BYTES) {
    throw new Error(
      `That is ${Math.ceil(total / 1024 / 1024)} MB. The limit is ${MAX_BYTES / 1024 / 1024} MB.`,
    );
  }

  return {
    folder,
    files,
    skipped: [...result.skipped, ...ignored]
      .map((absolute) => publicPath(absolute))
      .toSorted((left, right) => left.localeCompare(right)),
    ignoredByGit,
  };
}
