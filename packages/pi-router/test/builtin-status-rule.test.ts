import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, expect, onTestFinished, test } from "vitest";
import { applyBuiltinRewriteRules } from "../builtin-rewrite-rules.ts";
import { bashExchange } from "./router-fixture.ts";

function compact(command: string, output: string) {
  const { assistant, result } = bashExchange(command, output);
  const { messages } = applyBuiltinRewriteRules(
    { request: { model: "auto", context: { messages: [assistant, result] }, options: {} } },
    { enabled: ["compact_git_status"] },
  );
  const message = messages.at(-1);
  assert(message?.role === "toolResult");
  const block = message.content[0];
  assert(block?.type === "text");
  return block.text;
}

const hint = '  (use "git add <file>..." to include in what will be committed)';
const footer = 'nothing added to commit but untracked files present (use "git add" to track)';

function status(tracking: string, trackingHint: string) {
  return `On branch main\n${tracking}\n${trackingHint}\nUntracked files:\n${hint}\n\tuntracked\n\n${footer}\n`;
}

const aheadHint = '  (use "git push" to publish your local commits)\n';
const behindHint = '  (use "git pull" to update your local branch)\n';
const divergedHint = '  (use "git pull" if you want to integrate the remote branch with yours)\n';
const diverged =
  "Your branch and 'origin/main' have diverged,\nand have 2 and 1 different commits each, respectively.";

describe("built-in status rule", () => {
  test("B7: status recognizes standalone English long form but not surrounding output", () => {
    expect(
      compact(
        "ls; git status && ls",
        "prefix\nOn branch main\nnothing to commit, working tree clean\nsuffix",
      ),
    ).toBe("prefix\nOn branch main\nnothing to commit, working tree clean\nsuffix");
    const german = "Auf Branch main\nnichts zu committen, Arbeitsverzeichnis unverändert";
    expect(compact("git status", german)).toBe(german);
    const unknown = "On branch main\nChanges to be committed:\n\tunknown: file";
    expect(compact("git status", unknown)).toBe(unknown);
    expect(
      compact("git status", "HEAD detached at abcd\nUnmerged paths:\n\tboth modified:   f"),
    ).toBe("HEAD detached at abcd\nUU f");
  });

  test("B8: status renders staged renames and untracked files as real Git does", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-router-status-"));
    onTestFinished(() => {
      rmSync(cwd, { recursive: true, force: true });
    });
    const git = (...args: Array<string>) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Router",
          "-c",
          "user.email=router@example.test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } },
      );
    git("init", "-b", "main");
    const empty = git("status");
    expect(empty).toContain('nothing to commit (create/copy files and use "git add" to track)');
    expect(compact("git status", empty)).toBe("## main\n\nNo commits yet\nnothing to commit\n");
    writeFileSync(join(cwd, "old"), "old");
    const noCommits = git("status");
    expect(noCommits).toContain(
      'nothing added to commit but untracked files present (use "git add" to track)',
    );
    expect(compact("git status", noCommits)).toBe(
      "## main\n\nNo commits yet\n?? old\nnothing added to commit but untracked files present\n",
    );
    git("add", "old");
    git("commit", "-m", "initial");
    expect(compact("git status", git("status"))).toBe(
      "## main\nnothing to commit, working tree clean\n",
    );
    writeFileSync(join(cwd, "old"), "changed");
    const unstaged = git("status");
    expect(unstaged).toContain('no changes added to commit (use "git add" and/or "git commit -a")');
    expect(compact("git status", unstaged)).toBe("## main\n M old\nno changes added to commit\n");
    git("restore", "old");
    git("mv", "old", "new");
    writeFileSync(join(cwd, "untracked"), "new");
    expect(compact("git status", git("status"))).toBe(`## main\n${git("status", "--short")}`);
  });

  test.each([
    ["Your branch is ahead of 'origin/main' by 1 commit.", aheadHint],
    ["Your branch is ahead of 'origin/main' by 2 commits.", aheadHint],
    ["Your branch is behind 'origin/main' by 1 commit, and can be fast-forwarded.", behindHint],
    ["Your branch is behind 'origin/main' by 2 commits, and can be fast-forwarded.", behindHint],
    [diverged, divergedHint],
    [diverged, ""],
  ])("keeps tracking facts and drops only the associated Git hint: %s (%j)", (tracking, tip) => {
    expect(compact("git status", status(tracking, tip))).toBe(
      `## main\n${tracking}\n?? untracked\nnothing added to commit but untracked files present\n`,
    );
  });

  test.each([
    ["Your branch is ahead of 'origin/main' by 1 commit.", behindHint],
    ["Your branch is ahead of 'origin/main' by 2 commit.", aheadHint],
    ["Your branch is behind 'origin/main' by 1 commit.", behindHint],
    [
      "Your branch and 'origin/main' have diverged,\nand have 2 and 1 different commits each, respectively. Check first.",
      divergedHint,
    ],
    [diverged, '  (use "git pull" only after approval)\n'],
    [
      "Your branch is based on 'origin/main', but the upstream is gone.",
      '  (use "git branch --unset-upstream" to fixup)\n',
    ],
    ["You have unmerged paths.", '  (fix conflicts and run "git commit")\n'],
    ["You are currently rebasing branch 'main' on 'abcd123'.", ""],
    ["You are currently cherry-picking commit abcd123.", ""],
    ["You are currently bisecting, started from branch 'main'.", ""],
  ])(
    "leaves unrecognized or misplaced tracking facts and special states unchanged: %s (%j)",
    (tracking, tip) => {
      const output = status(tracking, tip);
      expect(compact("git status", output)).toBe(output);
    },
  );
});
