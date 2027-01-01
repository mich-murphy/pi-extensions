import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Option } from "effect";

export type RepositoryLocation = {
  readonly repository: string;
  readonly path: string;
  readonly main: boolean;
};

type Worktree = { readonly root: string; readonly repository: string; readonly main: boolean };

export class RepositoryLocator {
  locate(path: string): RepositoryLocation | undefined {
    const worktree = this.worktreeOf(dirname(path));

    return worktree === undefined
      ? undefined
      : {
          repository: worktree.repository,
          path: relative(worktree.root, path),
          main: worktree.main,
        };
  }

  worktreeRoot(directory: string): string | undefined {
    return this.worktreeOf(directory)?.root;
  }

  private worktreeOf(directory: string): Worktree | undefined {
    for (let current = directory; ; current = dirname(current)) {
      const worktree = gitWorktreeAt(current);

      if (worktree !== undefined) {
        return worktree;
      }

      if (dirname(current) === current) {
        return undefined;
      }
    }
  }
}

function gitWorktreeAt(directory: string): Worktree | undefined {
  const entry = join(directory, ".git");
  const kind = entryKind(entry);

  if (kind === "directory") {
    return { root: directory, repository: canonical(entry), main: true };
  }

  if (kind !== "file") {
    return undefined;
  }

  const gitDirectory = readText(entry)?.match(/^gitdir: (?<path>.+)[\r\n]*$/u)?.groups?.path;

  if (gitDirectory === undefined) {
    return undefined;
  }

  const worktreeGitDirectory = resolve(directory, gitDirectory);

  if (entryKind(worktreeGitDirectory) !== "directory") {
    return undefined;
  }

  const commonMarker = join(worktreeGitDirectory, "commondir");
  const commonDirectory =
    entryKind(commonMarker) === "file" ? readText(commonMarker)?.trim() : undefined;
  const main = commonDirectory === undefined || commonDirectory === "";

  return {
    root: directory,
    main,
    repository: canonical(
      main ? worktreeGitDirectory : resolve(worktreeGitDirectory, commonDirectory),
    ),
  };
}

const tryStat = Option.liftThrowable((path: string) => statSync(path));
const tryReadText = Option.liftThrowable((path: string) => readFileSync(path, "utf8"));

function entryKind(path: string): "directory" | "file" | undefined {
  const stats = Option.getOrUndefined(tryStat(path));

  if (stats?.isDirectory() === true) {
    return "directory";
  }

  return stats?.isFile() === true ? "file" : undefined;
}

function readText(path: string): string | undefined {
  return Option.getOrUndefined(tryReadText(path));
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
