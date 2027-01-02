import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { sessionHandle } from "../adapter/handles.js";
import { connectLabel } from "../adapter/label.js";
import { config } from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";

type Facts = {
  readonly cwd?: string;
  readonly configured?: string;
  readonly worktree?: string;
  readonly sessionName?: string;
  readonly parentSession?: string;
  readonly branch?: string;
};

async function label({
  cwd = "/work/pi-extensions",
  configured = "Pi",
  worktree,
  sessionName,
  parentSession,
  branch,
}: Facts) {
  const box = await sandbox();
  const answer = join(box.home, "answer");
  box.setEnv("PATH", box.home);
  if (worktree !== undefined) {
    await writeFile(`${answer}--show-toplevel`, worktree === "" ? "\n" : `/work/${worktree}\n`);
  }
  if (branch !== undefined) {
    await writeFile(`${answer}--abbrev-ref`, `${branch}\n`);
  }
  if (worktree !== undefined || branch !== undefined) {
    await writeFile(join(box.home, "git"), `#!/bin/sh\nexec /bin/cat "${answer}$4"\n`, {
      mode: 0o700,
    });
  }
  return connectLabel(config({ label: configured, shareBranch: true }), {
    getCwd: () => cwd,
    getSessionName: () => sessionName,
    getHeader: () =>
      parentSession === undefined
        ? null
        : {
            type: "session",
            id: "child",
            timestamp: "2025-01-01T00:00:00.000Z",
            cwd,
            parentSession,
          },
  });
}

describe("Routing labels", () => {
  test.each<{ name: string; facts: Facts; label: string }>([
    { name: "cwd fallback", facts: {}, label: "pi-extensions · Pi" },
    {
      name: "worktree override with name, lineage and branch",
      facts: {
        worktree: "fix-peers",
        sessionName: "review",
        parentSession: "/secret/dir/t_abc.jsonl",
        branch: "feat/x",
      },
      label: "fix-peers · review · Pi · derived from s-2971 · branch feat/x at connect",
    },
    {
      name: "machine name omitted beside a location",
      facts: { configured: "alpha" },
      label: "pi-extensions",
    },
    {
      name: "machine name omitted beside a session name",
      facts: { cwd: "/", sessionName: "review", configured: "alpha" },
      label: "review",
    },
    { name: "machine name as sole part", facts: { cwd: "/", configured: "alpha" }, label: "alpha" },
    {
      name: "default when all fields are empty",
      facts: { cwd: "/", configured: " " },
      label: "Pi",
    },
    {
      name: "embedded separators stay in the session name",
      facts: { sessionName: "a · a" },
      label: "pi-extensions · a · a · Pi",
    },
    {
      name: "a separator-only name stays visible",
      facts: { sessionName: "· · ·" },
      label: "pi-extensions · · · · · Pi",
    },
    {
      name: "deduplicate entire cleaned parts",
      facts: { worktree: " repo ", sessionName: "repo\u009b", configured: "repo" },
      label: "repo",
    },
    {
      name: "drop the branch before an otherwise fitting name",
      facts: { sessionName: "n".repeat(100), branch: `feat/${"x".repeat(100)}` },
      label: `pi-extensions · ${"n".repeat(100)} · Pi`,
    },
    {
      name: "drop the too-large middle part and its entire suffix",
      facts: { sessionName: "界".repeat(50), branch: "feat/x" },
      label: "pi-extensions",
    },
    {
      name: "lineage after the final underscore",
      facts: { parentSession: "/secret/dir/t_old_abc.jsonl" },
      label: "pi-extensions · Pi · derived from s-2971",
    },
    {
      name: "historical parent at the first separator",
      facts: { parentSession: "/secret/_abc.jsonl" },
      label: "pi-extensions · Pi · derived from s-2971",
    },
    {
      name: "internal jsonl text in a renamed parent file",
      facts: { parentSession: "/secret/t_abc.jsonl.backup.jsonl" },
      label: `pi-extensions · Pi · derived from ${sessionHandle("alpha", "abc.jsonl.backup")}`,
    },
    {
      name: "blank or detached git output falls back without publishing a branch",
      facts: { worktree: "", branch: "HEAD" },
      label: "pi-extensions · Pi",
    },
    {
      name: "no parent identifier without a separator",
      facts: { parentSession: "/secret/no-separator.jsonl" },
      label: "pi-extensions · Pi",
    },
    {
      name: "no parent identifier after a trailing separator",
      facts: { parentSession: "/secret/trailing_.jsonl" },
      label: "pi-extensions · Pi",
    },
    {
      name: "escape-free authored label",
      facts: { cwd: "/", configured: "a\u001b[31mb\u202ec\n\td\u009b" },
      label: "a [31mb c d",
    },
    {
      name: "sanitize every visible part before joining",
      facts: {
        worktree: " \u001b",
        cwd: "/work/界\u007frepo",
        configured: "C\u2069é",
        sessionName: "\ud800\u001f\u3000😀",
        branch: "f\u0080\n\tx",
      },
      label: "界 repo · � 😀 · C é · branch f x at connect",
    },
  ])("composes a label with $name", async ({ facts, label: expected }) => {
    await expect(label(facts)).resolves.toBe(expected);
  });

  test.each([
    ["ASCII below cap", "a".repeat(127), "a".repeat(127)],
    ["ASCII at cap", "a".repeat(128), "a".repeat(128)],
    ["ASCII over cap", "a".repeat(129), `${"a".repeat(125)}…`],
    ["two-byte text at cap", "é".repeat(64), "é".repeat(64)],
    ["two-byte text over cap", "é".repeat(65), `${"é".repeat(62)}…`],
    ["the long primary example", "é".repeat(100), `${"é".repeat(62)}…`],
    ["three-byte text at cap", `${"界".repeat(42)}ab`, `${"界".repeat(42)}ab`],
    ["three-byte text one byte over cap", `${"界".repeat(42)}abc`, `${"界".repeat(41)}…`],
    ["astral text at cap", "😀".repeat(32), "😀".repeat(32)],
    ["astral text one byte over cap", `${"😀".repeat(32)}a`, `${"😀".repeat(31)}…`],
  ])("uses a whole-code-point prefix for %s", async (_name, input, expected) => {
    await expect(label({ cwd: `/work/${input}` })).resolves.toBe(expected);
  });
});
