import { describe, expect, test } from "vitest";
import { composeLabel } from "../adapter/label.js";
import type { LabelFacts } from "../adapter/label.js";

const defaults = { machineId: "alpha", cwd: "/work/pi-extensions", configured: "Pi" };

describe("Routing labels", () => {
  test.each<{ name: string; facts: Partial<LabelFacts>; label: string }>([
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
  ])("composes a label with $name", ({ facts, label }) => {
    expect(composeLabel({ ...defaults, ...facts })).toBe(label);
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
  ])("uses a whole-code-point prefix for %s", (_name, input, label) => {
    expect(composeLabel({ ...defaults, worktree: input })).toBe(label);
  });
});
