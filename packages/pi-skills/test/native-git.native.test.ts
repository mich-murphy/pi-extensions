import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { join, relative } from "node:path";
import { describe, expect, test } from "vitest";
import { RepositoryLocator } from "../repository.ts";
import { linkedWorktree, mainCheckout, separateGitDir, workspace } from "./support/files.ts";

function git(cwd: string, ...args: ReadonlyArray<string>): string {
  const result = spawnSync("git", ["-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    timeout: 3000,
  });
  return gitOutput(result);
}

function gitOutput(result: SpawnSyncReturns<string>): string {
  expect(result.error).toBeUndefined();
  expect({
    status: result.status,
    stderr: result.status === 0 ? undefined : result.stderr,
  }).toStrictEqual({ status: 0, stderr: undefined });
  return result.stdout.trim();
}

function probeGit(): SpawnSyncReturns<string> {
  using w = workspace();
  return spawnSync("git", ["--version"], { cwd: w.cwd, encoding: "utf8", timeout: 3000 });
}

function gitMissing({ error }: SpawnSyncReturns<string>): boolean {
  return error !== undefined && "code" in error && error.code === "ENOENT";
}

function locations(base: string) {
  const locator = new RepositoryLocator();
  return ["main", "separate", "linked"].map((name) => {
    const dir = join(base, name);
    const location = locator.locate(join(dir, "nested/AGENTS.md"));
    return {
      root: relative(base, locator.worktreeRoot(dir) ?? base),
      path: location?.path,
      commonDir: relative(base, location?.repository ?? base),
      main: location?.main,
    };
  });
}

describe("Git repository fixture parity", () => {
  const version = probeGit();
  test.skipIf(gitMissing(version))(
    "hand-built main, separate and linked layouts resolve like real Git checkouts",
    () => {
      gitOutput(version);
      using w = workspace();
      const generated = join(w.cwd, "git");
      const fake = join(w.cwd, "fixtures");
      mainCheckout(join(fake, "main"));
      const common = separateGitDir(join(fake, "separate"), join(fake, "common"));
      linkedWorktree(join(fake, "linked"), common);

      git(w.cwd, "init", join(generated, "main"));
      git(
        w.cwd,
        "init",
        "--separate-git-dir",
        join(generated, "common"),
        join(generated, "separate"),
      );
      git(
        join(generated, "separate"),
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "Initial fixture commit",
      );
      git(join(generated, "separate"), "worktree", "add", "--detach", join(generated, "linked"));
      const expected = [
        { root: "main", path: "nested/AGENTS.md", commonDir: "main/.git", main: true },
        { root: "separate", path: "nested/AGENTS.md", commonDir: "common", main: true },
        { root: "linked", path: "nested/AGENTS.md", commonDir: "common", main: false },
      ];
      expect(locations(fake)).toStrictEqual(expected);
      expect(locations(generated)).toStrictEqual(expected);
    },
  );
});
