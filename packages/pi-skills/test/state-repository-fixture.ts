import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function git(root: string, ...args: ReadonlyArray<string>): void {
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 5000,
  });
}

export function realWorktrees(root: string) {
  const main = join(root, "main");
  const first = join(root, "a-linked");
  const second = join(root, "z-linked");
  const other = join(root, "other");
  git(root, "init", "-q", main);
  git(
    root,
    "-C",
    main,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  );
  git(root, "-C", main, "worktree", "add", "-q", "--detach", first);
  git(root, "-C", main, "worktree", "add", "-q", "--detach", second);
  git(root, "init", "-q", other);
  return { root, main, first, second, other, common: join(main, ".git") };
}

export function prunedWorktree({ root, main }: ReturnType<typeof realWorktrees>) {
  const checkout = join(root, "former-worktree");
  const stale = join(root, "pruned");
  git(root, "-C", main, "worktree", "add", "-q", "--detach", checkout);
  renameSync(checkout, stale);
  git(root, "-C", main, "worktree", "prune", "--expire", "now");
  return stale;
}

export function fixtureFile(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "fixture\n");
  return path;
}
