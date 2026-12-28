import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";

const Destination = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[\w][\w .-]{0,39}$/u)),
  url: Schema.String.check(
    Schema.isPattern(/^(?:https:\/\/[a-z\d.-]+(?::\d+)?|http:\/\/127\.0\.0\.1:\d+)$/u),
  ),
  roots: Schema.Array(Schema.String.check(Schema.isPattern(/^(?:~\/|\/)./u))),
});

const Settings = Schema.Struct({
  version: Schema.Literal(2),
  destinations: Schema.Array(Destination),
});

export type Destination = typeof Destination.Type;

export type Placement = {
  readonly destination: Destination;
  readonly path: string;
  readonly base: string;
  readonly repository: string | undefined;
};

type Repository = { readonly top: string; readonly linked: boolean };

const decodeSettings = Schema.decodeUnknownSync(Schema.fromJsonString(Settings));

function isMissing(error: unknown): boolean {
  return ["ENOENT", "ENOTDIR"].includes(errnoCode(error) ?? "");
}

async function unlessMissing<T>(attempt: Promise<T>): Promise<T | undefined> {
  try {
    return await attempt;
  } catch (error) {
    if (isMissing(error)) {
      return undefined;
    }

    throw error;
  }
}

export function resolvePath(path: string, cwd: string, home: string): string {
  return path.startsWith("~/") ? join(home, path.slice(2)) : resolve(cwd, path);
}

export async function readDestinations(file: string): Promise<ReadonlyArray<Destination>> {
  const text = await unlessMissing(readFile(file, "utf8"));

  if (text === undefined) {
    return [];
  }

  let destinations: ReadonlyArray<Destination>;

  try {
    ({ destinations } = decodeSettings(text));
  } catch {
    throw new Error(`${file} is not valid. Each destination needs a name, an https URL and roots.`);
  }

  if (new Set(destinations.map(({ name }) => name)).size < destinations.length) {
    throw new Error(`${file} has two destinations with the same name.`);
  }

  return destinations;
}

function contains(folder: string, path: string): boolean {
  const route = relative(folder, path);

  return route !== ".." && !route.startsWith(`..${sep}`) && !isAbsolute(route);
}

async function findRepository(directory: string): Promise<Repository | undefined> {
  const info = await unlessMissing(lstat(join(directory, ".git")));

  if (info !== undefined) {
    return { top: directory, linked: info.isFile() };
  }

  const parent = dirname(directory);

  return parent === directory ? undefined : findRepository(parent);
}

async function mainRepository(top: string): Promise<string | undefined> {
  const link = join(top, ".git");
  const target = /^gitdir: (?<target>.+)$/mu.exec(await readFile(link, "utf8"))?.groups?.target;
  const record = resolve(top, target ?? "");

  if (basename(dirname(record)) !== "worktrees") {
    return undefined;
  }

  const listed = await unlessMissing(readFile(join(record, "gitdir"), "utf8"));
  const worktree =
    listed === undefined
      ? undefined
      : await unlessMissing(realpath(resolve(record, listed.trim())));

  if (worktree !== link) {
    throw new Error(`${top} says it is a Git worktree, but its main repository doesn't list it.`);
  }

  const common = await realpath(dirname(dirname(record)));

  return basename(common) === ".git" ? dirname(common) : common;
}

export async function place(
  path: string,
  destinations: ReadonlyArray<Destination>,
  home: string,
): Promise<Placement> {
  const canonical = await realpath(path);
  const repository = await findRepository(canonical);
  const main = repository?.linked === true ? await mainRepository(repository.top) : undefined;
  const matches = await Promise.all(
    destinations.flatMap((destination) =>
      destination.roots.map(async (root) => {
        const folder = await unlessMissing(
          realpath(root.startsWith("~/") ? join(home, root.slice(2)) : root),
        );

        if (folder !== undefined && contains(folder, canonical)) {
          return [{ destination, base: folder }];
        }

        return folder !== undefined && main !== undefined && contains(folder, main)
          ? [{ destination, base: repository?.top ?? folder }]
          : [];
      }),
    ),
  );
  const [first, ...others] = matches.flat();

  if (first === undefined) {
    throw new Error(`${canonical} isn't in a folder that belongs to an artifacts destination.`);
  }

  const conflict = others.find(({ destination }) => destination.name !== first.destination.name);

  if (conflict !== undefined) {
    throw new Error(
      `${canonical} belongs to both ${first.destination.name} and ${conflict.destination.name}.`,
    );
  }

  return { ...first, path: canonical, repository: repository?.top };
}
