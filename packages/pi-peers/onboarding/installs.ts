import { lstat, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { errnoCode } from "../../shared/errno.js";
import { regularBytes } from "./files.js";
import { decodeCached, decodeManaged, decodeRecord, parseJson } from "./schema.js";

const INSTALL = /^(?:repair-)?install-[0-9a-f]{24}$/u;

export const INSTALL_GRACE_MS = 60 * 60 * 1000;

export const UNFINISHED = ["pending.json", "prepared.json", "repair.json", "reset.json"] as const;

function rootOf(directory: string, executable: string): string | undefined {
  const inside = relative(directory, executable);

  return inside === "" || inside.startsWith("..") || isAbsolute(inside)
    ? undefined
    : inside.split(sep)[0];
}

async function marker(path: string): Promise<string | undefined> {
  try {
    const bytes = await regularBytes(path);

    const executable = bytes === undefined ? undefined : decodeRecord(parseJson(bytes)).executable;

    return typeof executable === "string" ? executable : undefined;
  } catch (error) {
    if (errnoCode(error) === "ENOTDIR") {
      return undefined;
    }

    throw error;
  }
}

async function superseded(
  directory: string,
  name: string,
  kept: ReadonlyArray<string>,
  now: number,
): Promise<boolean> {
  try {
    const folder = join(directory, name);
    const stat = await lstat(folder);

    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      now - stat.mtimeMs < INSTALL_GRACE_MS ||
      kept.some((executable) => rootOf(directory, executable) === name)
    ) {
      return false;
    }

    const entries = await readdir(folder);
    const marked = await Promise.all(
      entries.map(async (entry) => marker(join(folder, entry, "installed.json"))),
    );

    return !marked.some((executable) => executable !== undefined && kept.includes(executable));
  } catch {
    return false;
  }
}

export async function pruneSupersededInstalls(
  directory: string,
  executables: ReadonlyArray<string>,
  now = Date.now(),
): Promise<number> {
  try {
    const unfinished = await Promise.all(
      UNFINISHED.map(async (name) => regularBytes(join(directory, name))),
    );

    if (unfinished.some((bytes) => bytes !== undefined)) {
      return 0;
    }

    const [installed, metadata] = await Promise.all([
      regularBytes(join(directory, "installed.json")),
      regularBytes(join(directory, "setup.json")),
    ]);

    const recorded = [
      installed === undefined ? undefined : decodeCached(parseJson(installed)).executable,
      metadata === undefined ? undefined : decodeManaged(parseJson(metadata)).executable,
    ].filter((executable): executable is string => executable !== undefined);

    const kept = [...executables, ...recorded];

    const entries = await readdir(directory);
    const names = entries.filter((name) => INSTALL.test(name));
    const verdicts = await Promise.all(
      names.map(async (name) => superseded(directory, name, kept, now)),
    );
    const removed = await Promise.allSettled(
      names
        .filter((_, index) => verdicts[index] === true)
        .map(async (name) => rm(join(directory, name), { recursive: true, force: true })),
    );

    return removed.filter((result) => result.status === "fulfilled").length;
  } catch {
    return 0;
  }
}
