import { arrays, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { assert, describe, expect, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { applyBuiltinRewriteRules } from "../builtin-rewrite-rules.ts";
import type { RewriteInput } from "../contract.ts";
import { bashExchange } from "./router-fixture.ts";

type Conversation = RewriteInput["request"]["context"]["messages"];
const diff = "compact_git_diff";
const status = "compact_git_status";
const grep = "compact_grep";
const enabled = [diff, status, grep];

function list(count: number, make: (i: number) => string): Array<string> {
  return Array.from({ length: count }, (_, index) => make(index));
}

function diffText(changes: number, context = 0, value = "content") {
  return [
    "diff --git a/f b/f",
    `@@ -1,${context} +1,${changes + context} @@`,
    ...list(changes, () => `+${value}`),
    ...list(context, () => " context"),
  ].join("\n");
}

function statusText(staged: number, untracked = 0, value = "file-") {
  return [
    "On branch main",
    "Changes to be committed:",
    '  (use "git restore --staged <file>..." to unstage)',
    ...list(staged, (i) => `\tmodified:   ${value}${i}`),
    "Untracked files:",
    ...list(untracked, (i) => `\t${value}u${i}`),
  ].join("\n");
}

function grepText(count: number, filename = "file", value = "result") {
  return list(count, (i) => `${filename}:${i + 1}:${value}`).join("\n");
}

function rewrite(messages: Conversation, rules = enabled): Conversation {
  return applyBuiltinRewriteRules(
    { request: { model: "auto", context: { messages }, options: {} } },
    { enabled: rules },
  ).messages;
}

function compact(command: string, output: string, rules = enabled): string {
  const { assistant, result } = bashExchange(command, output);
  const message = rewrite([assistant, result], rules).at(-1);
  assert(message?.role === "toolResult");
  const block = message.content[0];
  assert(block?.type === "text");
  return block.text;
}

const modes = [
  { id: diff, command: "git diff", output: diffText(150) },
  { id: status, command: "git status", output: statusText(20, 12) },
  { id: grep, command: "rg -n query", output: grepText(32) },
];

function sampleOutputs(value: string, count: number) {
  return [
    ["git diff", diffText(count, 0, value)],
    ["git status", statusText(count, 0, value)],
    ["rg -n query", grepText(count, "f", value)],
  ] as const;
}

function clippedLines(output: string): Array<string> {
  return output.split("\n");
}

function renderRows(
  records: ReadonlyArray<string>,
  diagnostics: ReadonlyArray<readonly [number, string]>,
  marker: readonly [number, string] = [-1, ""],
) {
  const markers = new Map([marker]);
  const gaps = new Map<number, Array<string>>();
  for (const [index, value] of diagnostics) {
    const rows = gaps.get(index) ?? [];
    rows.push(value);
    gaps.set(index, rows);
  }
  return records
    .flatMap((line, index) => [
      ...(gaps.get(index) ?? []),
      ...[line, markers.get(index)].filter(Boolean),
    ])
    .join("\n");
}

function previewMatch(line: string) {
  return line.length <= 250 ? line : `${line.slice(0, 249).replace(/[\ud800-\udbff]$/u, "")}…`;
}

function previewStatus(line: string, index: number) {
  return ["## main", ""][index] ?? `?? ${line.slice(1)}`;
}

function diagnosticOutcome(mode: "preserve" | "decline", output: string) {
  return output.includes("\u001b") || output.includes("\u009b") ? "decline" : mode;
}

function strictlyShorterOrUnchanged(actual: string, original: string) {
  return actual === original || actual.length < original.length;
}

describe("built-in rewrite rules", () => {
  test.each(["grep -hn x a b", "grep --no-filename --line-number x a b"])(
    "review 3 finding 5: does not merge files with hidden names (%s)",
    (command) => {
      const one = list(15, (i) => `${i + 1}:matching content x ${i + 1}`).join("\n");
      const output = `${one}\n${one}`;
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each(["grep -Hn x 'log:1' 'log:2'", "grep --with-filename --line-number x log:1 log:2"])(
    "review 3 finding 5: does not merge colon-containing paths (%s)",
    (command) => {
      const output = ["log:1", "log:2"]
        .map((file) => list(15, (i) => `${file}:${i + 1}:matching content x ${i + 1}`).join("\n"))
        .join("\n");
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each([
    ["cd . 2>missing-directory/errors; grep -H x a?", "missing-directory/errors"],
    ["cd . 2>>missing-directory/log; grep --with-filename x a?", "missing-directory/log"],
  ])("review 3 finding 6: does not charge shell redirection failures (%s)", (command, path) => {
    const diagnostic = `bash: line 1: ${path}: No such file or directory`;
    const matches = list(8, (i) => list(25, () => `a${i}:${"x".repeat(40)}`).join("\n"));
    const output = [diagnostic, ...matches].join("\n");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    String.raw`git status | head -1; printf 'no changes added to commit until approval\n'`,
    "true || git status; cat report",
  ])("review 3 finding 7: does not consume a status-shaped warning (%s)", (command) => {
    const output = "On branch main\nno changes added to commit until approval\n";
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    String.raw`find . -maxdepth 0 -exec sh -c 'cat report >&2' \; | grep -Hn x | cat`,
    String.raw`find . -maxdepth 0 -exec cat report \; | grep -Hn x check | head`,
  ])("review 3 finding 7: does not credit upstream diagnostics to grep (%s)", (command) => {
    const output = grepText(30, "check", "unrelated report content");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    "builtin export RADIUS_NO_PROCESS=1; git status",
    "command export RADIUS_NO_PROCESS=yes; git status",
  ])("review 3 finding 8: honors a wrapped opt-out (%s)", (command) => {
    const output = "On branch main\nUntracked files:\n\tfile";
    expect(compact(command, output)).toBe(output);
  });

  test.each(["\u001b[31m", "\u009b32m"])(
    "review 3: declines literal ANSI in an uncolored patch (%j)",
    (escape) => {
      const output = diffText(110, 0, `${escape}literal source`);
      expect(compact("git diff --no-color", output)).toBe(output);
    },
  );

  test.each([
    [
      "cd /repo && set -euo pipefail && mkdir -p build && export LC_ALL=C && grep -n needle input | head -50",
      [],
      40,
      [],
    ],
    [
      "cd /missing; export LC_ALL=C; grep -n needle input | head -50",
      ["bash: line 1: cd: /missing: No such file or directory"],
      25,
      ["[15 more matches]"],
    ],
  ] as const)(
    "reach: distinguishes literal shell setup from an earlier executable: %s",
    (command, diagnostics, count, summary) => {
      const matches = list(40, (i) => `${i + 1}:const needle: number = 123;`);
      expect(compact(command, [...diagnostics, ...matches].join("\n"))).toBe(
        [...diagnostics, ...matches.slice(0, count), ...summary].join("\n"),
      );
    },
  );

  test.each([
    "grep -r -m 40 needle src/ | head -50",
    "grep -R --max-count=40 needle src/ | cat",
    "rg -Ssu -g '*.ts' --glob='!test.ts' -t ts --type=ts --hidden --no-ignore --sort path --color=never --no-heading -m40 needle src/ | sort",
  ])(
    "reach: declines recursive file:text output without literal filename boundaries: %s",
    (command) => {
      const matches = list(40, (i) => `src/a.ts:const needle: number = ${i};`);
      const output = matches.join("\n");
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each([
    ["rg -n needle src | cat", "src/a.ts:", " in src/a.ts"],
    ["rg -n needle input | head -50", "", ""],
  ])(
    "reach: distinguishes a numbered single file from a directory: %s",
    (command, prefix, label) => {
      const lines = list(40, (i) => `${prefix}${i + 1}:const needle: 42: value`);
      expect(compact(command, lines.join("\n"))).toBe(
        [...lines.slice(0, 25), `[15 more matches${label}]`].join("\n"),
      );
    },
  );

  test.each([
    ["grep -H needle input src 2>&1 | sort", ["grep: src: Is a directory"]],
    ["grep -H needle input 2>/dev/null | cat", []],
  ] as const)(
    "reach: declines piped file:text output but keeps colons in direct searches: %s",
    (command, diagnostics) => {
      const matches = list(
        40,
        (i) => `input:const needle: number = ${String(i).padStart(2, "0")};`,
      );
      const output = [...diagnostics, ...matches].join("\n");
      expect(compact(command, output)).toBe(output);
      expect(compact("grep -H needle input", matches.join("\n"))).toBe(
        [...matches.slice(0, 25), "[15 more matches in input]"].join("\n"),
      );
    },
  );

  test("reach: GNU grep -r with no paths searches the working directory, not piped stdin", () => {
    const output = [
      grepText(15, "1", "needle in a file"),
      grepText(15, "2", "needle in a file"),
    ].join("\n");
    expect(compact("cat input | grep -rn needle", output)).toBe(output);
  });

  test("recursive GNU grep with a single operand does not infer a filename from numbered text", () => {
    const output = list(40, (i) => `${i + 1}:99:${"x".repeat(250)}`).join("\n");
    expect(compact("grep -rn x input", output)).toBe(output);
  });

  test.each(["grep -rn x src", "grep --recursive --line-number x ./src"])(
    "recursive GNU grep uses only the supplied directory as a numbered filename root: %s",
    (command) => {
      const matches = grepText(32, "src/input", "result with colon: x");
      const diagnostic = "other:7:foreign text";
      expect(compact(command, `${diagnostic}\n${matches}`)).toBe(
        `${diagnostic}\n${grepText(25, "src/input", "result with colon: x")}\n[7 more matches in src/input]`,
      );
    },
  );

  test("reach: grep stderr does not consume a match at the global cap", () => {
    const output = [
      "grep: src: Is a directory",
      ...list(8, (i) => list(25, () => `input${i}:const needle: number = 42;`).join("\n")),
    ].join("\n");
    expect(compact("grep -H needle input? src 2>&1 | sort", output)).toBe(output);
  });

  test("reach: declines a second grep even when it would read only stdin", () => {
    const matches = list(40, (i) => `${i + 1}:const needle: number = ${i};`);
    const output = matches.join("\n");
    expect(compact("grep -n needle input | grep -v skip | head -50", output)).toBe(output);
    expect(compact("grep -n needle input | grep -v skip report | head -50", output)).toBe(output);
  });

  test("reach: accepts brace pathspecs after git diff's option terminator", () => {
    const original = diffText(125, 0, "a long changed line");
    const expected = compact("git diff", original);
    expect(expected).not.toBe(original);
    expect(compact("git diff -- src/{a,b}.ts", original)).toBe(expected);
  });

  test("reach: declines piped status with a trailing producer", () => {
    const body = "On branch main\n\nChanges to be committed:\n\tmodified:   file\n\n";
    const output = `${body}---\n`;
    expect(compact(String.raw`git status | head -50; printf '%s\n' ---`, output)).toBe(output);
  });

  test.each([
    "cd dir && git status",
    "git -C dir status",
    "TMP=one; export LC_ALL=C; set -eu; git status",
  ])("status shortens after silent setup or a Git directory option: %s", (command) => {
    const output =
      'On branch main\nUntracked files:\n  (use "git add <file>..." to include in what will be committed)\n\tfile\n\nnothing added to commit but untracked files present (use "git add" to track)\n';
    expect(compact(command, output)).toBe(
      "## main\n?? file\nnothing added to commit but untracked files present\n",
    );
  });

  test.each([
    ["cd missing; git status", "bash: line 1: cd: missing: No such file or directory\n", ""],
    ["cd dir && git status", "/lookup/dir\n", ""],
    ["git status", "", "\nOn branch other"],
    ["git status", "", "\nwarning: unreadable directory"],
    ["cd -; git status", "", ""],
    ["set; git status", "", ""],
    ["set -x; git status", "", ""],
    ["set -v; git status", "", ""],
    ["export -p; git status", "", ""],
    ["export; git status", "", ""],
    ["cd $(pwd); git status", "", ""],
    ["cd a || cd b; git status", "", ""],
  ])(
    "status declines unsupported layout or setup: %s (before %j, after %j)",
    (command, before, after) => {
      const output = `${before}${statusText(2, 1)}${after}`;
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each([
    "ls; grep -n needle input | head -50",
    "set; grep -n needle input | head -50",
    "export -p; grep -n needle input | head -50",
    "mkdir -v build; grep -n needle input | head -50",
    "grep -rn -A 2 needle input | head -50",
    "rg -n -g '*.ts' --sort -o needle src | head -50",
  ])("reach: declines competing stdout and non-match output modes: %s", (command) => {
    const output = list(40, (i) => `${i + 1}:const needle: 42: value`).join("\n");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    [
      "cd /nonexistent-directory; grep -Hn x a?",
      "bash: line 1: cd: /nonexistent-directory: No such file or directory",
    ],
    [
      "cd /another-missing-directory; grep -Hn x a?",
      "shell:7: cd: missing: No such file or directory",
    ],
  ])("G1: does not charge shell diagnostics to the match budget: %s", (command, diagnostic) => {
    const output = [diagnostic, ...list(8, (i) => grepText(25, `a${i}`, "x".repeat(40)))].join(
      "\n",
    );
    expect(compact(command, output)).toBe(output);
    const matches = list(30, () => "a0:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
    const plain = matches.join("\n");
    const mixed = ["a0:subshell diagnostic", ...matches].join("\n");
    expect(compact("grep -H x a0", plain)).not.toBe(plain);
    expect(compact("cd /nonexistent-directory; grep -H x a0", mixed)).toBe(mixed);
  });

  test.each([
    ["rg x", `${"\n".repeat(5)}\n\n[Showing lines 1-34 of 2034. Full output: /tmp/output]`],
    [
      "rg -n x",
      `${"\n".repeat(6)}\n\n[Showing lines 1-35 of 2035 (50KB limit). Full output: /tmp/out]`,
    ],
  ])("G2: counts real blank lines before a truncation note: %s", (command, suffix) => {
    const output = grepText(30, "f", "long matching content") + suffix;
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    "rg x input |\n  cat <report",
    "rg x input | cat -- -n",
    "rg x input |\n # continuation\n sort 0<report",
    "rg -Hn x input | cat -- -s",
    "rg -Hn x input |\n cat <report",
  ])("G3: does not use an independent filter input: %s", (command) => {
    const output = grepText(30, "check", "unrelated report content");
    expect(compact(command, output)).toBe(output);
    const eligible = grepText(30, "input", "unrelated report content");
    expect(compact("rg -Hn x input | cat", eligible)).not.toBe(eligible);
    expect(compact(command.replace("rg x", "rg -Hn x"), eligible)).toBe(eligible);
  });

  test.each([
    "grep x input",
    "grep x input | cat",
    "rg x input",
    "rg x <input",
    "cat input | rg x",
  ])("does not infer match framing from raw matches: %s", (command) => {
    const output = grepText(30, "check", "matching content x");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    ["grep -Hn --label -e -o x <input", "-e"],
    ["grep -Hn --label --file --only-matching x <input", "--file"],
  ])("G4: does not hide the output mode behind a label operand: %s", (command, label) => {
    const output = grepText(30, label, "x");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    "export RADIUS_NO_PROCESS+=1; git status",
    "declare -x RADIUS_NO_PROCESS+=yes; git status",
  ])("G5: honors append assignments: %s", (command) => {
    const output = "On branch main\nUntracked files:\n\tfile";
    expect(compact(command, output)).toBe(output);
  });

  test.each(["grep -Hn 'RADIUS_NO_PROCESS=1' config", "grep -Hn -e RADIUS_NO_PROCESS=1 -- config"])(
    "G5: does not treat a search pattern as an assignment: %s",
    (command) => {
      const output = grepText(30, "config", "RADIUS_NO_PROCESS=1");
      expect(compact(command, output)).toBe(
        `${grepText(25, "config", "RADIUS_NO_PROCESS=1")}\n[5 more matches in config]`,
      );
    },
  );

  test.each([
    ["git diff | sed '5d'", "+first file changed content"],
    ["git diff | sed -e '5d'", "-first file removed content"],
  ])("G6: declines edits without a hunk header in a named file: %s", (command, edit) => {
    const output = [
      "diff --git a/f b/f",
      "index 1111111..2222222 100644",
      "--- a/f",
      "+++ b/f",
      ...list(120, () => edit),
      "diff --git a/g b/g",
      "@@ -0,0 +1,120 @@",
      ...list(120, () => "+second file changed content"),
    ].join("\n");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    ["@@ -0,0 +1,101 @@", "+"],
    ["@@ -1,101 +0,0 @@", "-"],
  ])("G7: does not attach a no-newline marker to an unrelated edit: %s", (header, prefix) => {
    const output = [
      "diff --git a/f b/f",
      header,
      ...list(100, () => `${prefix}ordinary line`),
      `${prefix}the final changed line without a trailing newline`,
      String.raw`\ No newline at end of file`,
    ].join("\n");
    expect(compact("git diff", output)).toBe(output);
  });

  const orphanCases = (() => {
    const output = grepText(30, "check", "unrelated report content");
    const exact = bashExchange(
      "rg x",
      list(30, () => "check:1:unrelated report content").join("\n"),
    );
    const { assistant, result } = bashExchange("rg -n x", output);
    const first = { ...result, content: [{ type: "text" as const, text: "one" }] };
    const next = { role: "user" as const, content: "next question", timestamp: 3 };
    return [
      ["review example", [exact.assistant, first, next, exact.result]],
      ["new turn", [assistant, first, next, result]],
      ["duplicate", [assistant, first, result]],
      ["aborted", [{ ...assistant, stopReason: "aborted" }, result]],
      ["error", [{ ...assistant, stopReason: "error" }, result]],
      ["intervening assistant", [assistant, { ...assistant, content: [] }, result]],
    ] satisfies Array<[string, Conversation]>;
  })();
  test.each(orphanCases)("H: does not reuse stale or failed calls (%s)", (_kind, messages) => {
    expect(rewrite(messages)).toStrictEqual(messages);
  });

  test.each([
    ["grep -Hn x 1 2", ["1", "2"]],
    ["grep --with-filename --line-number x 007 42", ["007", "42"]],
  ] as const)("I: keeps numeric filenames in separate buckets: %s", (command, names) => {
    const output = names.map((file) => grepText(15, file, "matching content x")).join("\n");
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    ["nothing to commit, working tree clean", '  (use "git restore" only after backing up)'],
    [
      'no changes added to commit (use "git add" and/or "git commit -a")',
      '  (use "git add" only after checking the file)',
    ],
  ])("J: preserves hint-shaped output after a terminal status line: %s", (terminal, warning) => {
    const command = `git status; printf '${warning}\\n'`;
    const output = `On branch main\n${terminal}\n${warning}`;
    expect(compact(command, output)).toBe(output);
  });

  test.each(["grep: missing: No such file or directory", "search interrupted"])(
    "review 7: keeps diagnostics separate from the match cap (%s)",
    (diagnostic) => {
      const matches = list(201, (i) => `${i % 8}f:${i + 1}:${"result ".repeat(8)}`);
      const output = [diagnostic, ...matches, "extra:1:another match", diagnostic].join("\n");
      const paths = [...list(8, (i) => `${i}f`), "extra", "missing"].join(" ");
      expect(compact(`grep -Hn x ${paths} 2>&1 | LC_ALL=C sort`, output)).toBe(
        [
          diagnostic,
          ...matches.slice(0, 193),
          "[1 more matches in 0f]",
          ...matches.slice(193, 200),
          diagnostic,
          "[1 more matches]",
        ].join("\n"),
      );
    },
  );

  test.each([
    ["cat report || rg -n x", "rg -n x", grepText(32, "input")],
    ["cd x ||\n git diff", "git diff", diffText(150)],
    ["cat report; rg -Hn x input > /dev/null", "rg -Hn x input", grepText(32, "input")],
    ["cd x; rg -Hn x input 1>&2", "rg -Hn x input", grepText(32, "input")],
    ["cat report; rg -Hn x input", "rg -Hn x input", grepText(32, "input")],
    ["rg -Hn x input | cat <report", "rg -Hn x input | cat", grepText(32, "input")],
    ["rg -Hn x input | cat report", "rg -Hn x input | cat", grepText(32, "input")],
    ["rg -Hn x input | sort -r report", "rg -Hn x input | sort -r", grepText(32, "input")],
    ["git diff | cat report", "git diff | cat", diffText(150)],
    ["git diff | head -n 200 report", "git diff | head -n 200", diffText(150)],
  ] as const)(
    "review 9: does not shorten another producer's output: %s",
    (command, control, output) => {
      expect(compact(control, output)).not.toBe(output);
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each(["cd x && git diff", "cd x; git diff"])("review 9: accepts %s", (command) => {
    const output = diffText(150);
    const expected = compact("git diff", output);
    expect(expected).not.toBe(output);
    expect(compact(command, output)).toBe(expected);
  });

  test.each(["grep -Hn -e '2'<input -o", "grep -Hn -e -e -o input", "grep -Hne -e -o input"])(
    "review 10: sees excluded options after pattern operands: %s",
    (command) => {
      const name = ["input", "(standard input)"][Number(command.includes("<"))];
      const output = grepText(32, name);
      expect(compact(command.replace(" -o", ""), output)).not.toBe(output);
      expect(compact(command, output)).toBe(output);
    },
  );

  test.each(["declare -x RADIUS_NO_PROCESS=1", "env RADIUS_NO_PROCESS='yes'"])(
    "review 11: honours an opt-out outside leading assignments: %s",
    (setting) => {
      const output = statusText(20, 11);
      expect(compact("git status", output)).not.toBe(output);
      expect(compact(`${setting}; git status`, output)).toBe(output);
      expect(compact(`${setting.replace(/=.*/u, "=0")}; git status`, output)).toBe(output);
      expect(compact("export RADIUS_NO_PROCESS=0; git status", output)).not.toBe(output);
    },
  );

  test("review 12: declines a partial section whose hunk start is missing", () => {
    const second = diffText(120, 0, "second file line");
    const output = [...list(120, (i) => `+partial line ${i}`), second].join("\n");
    expect(compact("git diff | tail -n 260", second)).not.toBe(second);
    expect(compact("git diff | tail -n 260", output)).toBe(output);
  });

  test("review 13: keeps the no-newline marker and diagnostics after a clipped hunk", () => {
    const value = "changed line ".repeat(8);
    const trailer = "\\ No newline at end of file\n+ warning: partial diff";
    const output = `${diffText(101, 0, value)}\n${trailer}`;
    expect(compact("git diff", output)).toBe(output);
  });

  test("review 13: total diff omissions count original lines, not the per-file summary", () => {
    const retained = [...list(4, () => diffText(98)), diffText(97)].join("\n");
    expect(compact("git diff", `${retained}\n${diffText(120)}`)).toBe(
      `${retained}\n[122 more lines in 1 files]`,
    );
  });

  test("review 13: declines a total cut that would lose a diagnostic or no-newline marker", () => {
    const patches = list(5, () => diffText(100)).join("\n");
    expect(compact("git diff", patches)).not.toBe(patches);
    const output = `${patches}\n\\ No newline at end of file\nwarning: incomplete diff`;
    expect(compact("git diff", output)).toBe(output);
  });

  test.each([
    "No commits yet",
    "Your branch and 'origin/main' have diverged,\nand have 1 and 2 different commits each, respectively.",
  ])("review 14: handles the entire standard status with %s", (tracking) => {
    const output = [
      "On branch main",
      "",
      tracking,
      "",
      "Untracked files:",
      '  (use "git add <file>..." to include in what will be committed)',
      ...list(11, (i) => `\tfile-${i}`),
    ].join("\n");
    expect(compact("git status", output)).toBe(
      ["## main", "", tracking, ...list(10, (i) => `?? file-${i}`), "[1 more]"].join("\n"),
    );
  });

  test("review 15: preserves leading whitespace in staged and untracked filenames", () => {
    const output = statusText(2, 1, " file-");
    expect(compact("git status", output)).toBe("## main\nM   file-0\nM   file-1\n??  file-u0");
  });

  test("review 16: caps an omission line for a long path without losing the count", () => {
    const path = "a".repeat(260);
    const output = compact("rg -n x", grepText(30, path));
    expect(clippedLines(output)).toStrictEqual([
      ...list(25, () => `${"a".repeat(249)}…`),
      `[5 more matches in ${"a".repeat(229)}…]`,
    ]);
  });

  test.each(modes)(
    "B1: $id ignores results without an earlier matching successful one-block bash exchange",
    ({ command, output }) => {
      const { assistant, result } = bashExchange(command, output);
      const cases: Array<Conversation> = [
        [assistant, { ...result, toolName: "other" }],
        [assistant, { ...result, content: [...result.content, ...result.content] }],
        [
          assistant,
          { ...result, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
        ],
        [assistant, { ...result, isError: true }],
        [result, assistant],
        [assistant, { ...result, toolCallId: "unrelated" }],
        [
          {
            ...assistant,
            content: [
              { type: "toolCall", id: result.toolCallId, name: "other", arguments: { command } },
            ],
          },
          result,
        ],
        [
          {
            ...assistant,
            content: [
              { type: "toolCall", id: result.toolCallId, name: "bash", arguments: { command: 32 } },
            ],
          },
          result,
        ],
      ];
      const expected = structuredClone(cases);
      expect(compact(command, output)).not.toBe(output);
      expect(cases.map((messages) => rewrite(messages))).toStrictEqual(expected);
      expect(cases).toStrictEqual(expected);
    },
  );

  test(
    "B2: generated outputs never grow, even when a count line would cost more than it saves",
    () => {
      assertHegel(propertySettings(), (tc) => {
        const size = tc.draw(integers({ minValue: 0, maxValue: 510 }));
        const value = tc.draw(text());
        const samples = sampleOutputs(value, size);
        const barelyOverLimit = [
          ["git diff", diffText(101, 0, "")],
          ["git status", statusText(16, 0, value)],
          ["rg query", list(30, (i) => `f:${i}`).join("\n")],
        ] as const;
        for (const [command, output] of [...samples, ...barelyOverLimit]) {
          const actual = compact(command, output);
          expect(strictlyShorterOrUnchanged(actual, output)).toBe(true);
        }
      });
    },
    propertyTimeout(5000),
  );

  test.each(modes)("B3: $id honors opt-out values", ({ command, output }) => {
    expect(compact(`RADIUS_NO_PROCESS=1 ${command}`, output)).toBe(output);
    expect(compact(command, output)).not.toBe(output);
    expect(compact(`export RADIUS_NO_PROCESS=yes; ${command}`, output)).toBe(output);
    expect(compact(`RADIUS_NO_PROCESS='' ${command}`, output)).not.toBe(output);
    expect(compact(`RADIUS_NO_PROCESS=0 ${command}`, output)).not.toBe(output);
  });

  test("B4: diff checks the last pipeline, accepted filters, and the 25-line threshold", () => {
    const short = `\u001b[31m${diffText(22)}\u001b[0m`;
    const long = `\u001b[31m${diffText(23)}\u001b[0m`;
    expect(compact("git diff", short)).toBe(short);
    expect(
      ["head", "tail", "cat", "sed"].map((filter) =>
        compact(`git -C here --no-pager diff | ${filter}`, long),
      ),
    ).toStrictEqual(Array.from({ length: 4 }, () => long));
    const patch = diffText(120, 0, "patch content");
    const summary = compact("git diff", patch);
    expect(summary).not.toBe(patch);
    expect(
      ["head -200", "tail -200", "cat", "sed '300d'"].map((filter) =>
        compact(`git -C here --no-pager diff | ${filter}`, patch),
      ),
    ).toStrictEqual(list(4, () => summary));
    expect(compact("git diff && ls", long)).toBe(long);
    expect(compact("git diff | sort", long)).toBe(long);
    const combined = long.replace("@@ ", "@@@ ");
    expect(compact("git diff", combined)).toBe(combined);
  });

  test("B5: diff caps changed lines at 100 and total lines at 500", () => {
    expect(compact("git diff", diffText(100))).toBe(diffText(100));
    expect(compact("git diff", diffText(101, 0, "x".repeat(40)))).toBe(
      `${diffText(101, 0, "x".repeat(40)).split("\n").slice(0, -1).join("\n")}\n[1 more changed lines in this file]`,
    );
    const prefix = list(4, () => diffText(98));
    const full = [...prefix, diffText(98)].join("\n");
    expect(compact("git diff", full)).toBe(full);
    const longer = [
      ...prefix,
      diffText(97, 2, "x".repeat(40)).replaceAll(" context", " context".repeat(10)),
    ].join("\n");
    expect(clippedLines(compact("git diff", longer))).toStrictEqual([
      ...clippedLines(longer).slice(0, 499),
      "[2 more lines in 1 files]",
    ]);
  });

  test.each([
    "--stat",
    "--numstat",
    "--shortstat",
    "--dirstat=files",
    "--summary",
    "--name-only",
    "--name-status",
    "--raw",
    "--check",
    "--quiet",
    "-z",
    "--word-diff=plain",
    "--color-words",
  ])("B6: diff excludes %s", (flag) => {
    const output = diffText(150);
    expect(compact(`git diff ${flag}`, output)).toBe(output);
  });

  test("B9: status keeps 15 staged and 10 untracked files and counts any excess", () => {
    const staged = list(15, (i) => `M  file-${i}`);
    const untracked = list(10, (i) => `?? file-u${i}`);
    expect(compact("git status", statusText(15, 10))).toBe(
      ["## main", ...staged, ...untracked].join("\n"),
    );
    expect(compact("git status", statusText(16, 11))).toBe(
      ["## main", ...staged, "[1 more]", ...untracked, "[1 more]"].join("\n"),
    );
  });

  test.each(["--porcelain", "--porcelain=v2", "--short", "-s", "-z", "-v"])(
    "B10: status excludes %s",
    (flag) => {
      const output = statusText(5);
      expect(compact(`git status ${flag}`, output)).toBe(output);
    },
  );

  test("B11: grep checks command names, each final pipe, and the 30-line threshold", () => {
    const short = grepText(29);
    const long = grepText(30);
    expect(compact("rg -n patt", short)).toBe(short);
    const commands = [
      "rg -n p",
      "grep -Hn p file | head",
      "egrep -Hn p file | tail",
      "fgrep -Hn p file | cat",
      "ggrep -Hn p file | sort",
    ];
    expect(commands.map((command) => compact(command, long))).toStrictEqual(
      commands.map(() => `${grepText(25)}\n[5 more matches in file]`),
    );
    expect(compact("find . | xargs -n 1 -- grep -Hn p", long)).toBe(long);
    const unnumbered = list(30, () => "file:plain matching content").join("\n");
    expect(compact("rg p", unnumbered)).toBe(unnumbered);
    expect(compact("grep -H p file", unnumbered)).toBe(
      `${list(25, () => "file:plain matching content").join("\n")}\n[5 more matches in file]`,
    );
    for (const command of ["git grep p", "rg p | sed s/x/y/", "rg p && ls"]) {
      expect(compact(command, long)).toBe(long);
    }
  });

  test("B12: grep requires at least 90 percent recognizable lines (review 8)", () => {
    const unknown = [
      "",
      "unrecognized",
      "",
      "unrecognized",
      "",
      "unrecognized",
      "",
      "unrecognized",
      "",
      "unrecognized",
      "unrecognized",
    ];
    const allowed = `${grepText(90)}\n${unknown.slice(0, 10).join("\n")}`;
    const rejected = `${grepText(89)}\n${unknown.join("\n")}`;
    expect(compact("rg -n x", rejected)).toBe(rejected);
    expect(compact("rg -n x", allowed)).toBe(
      `${grepText(25)}\n[65 more matches in file]\n${unknown.slice(0, 10).join("\n")}`,
    );
  });

  test("B13: grep keeps 200 matches total, 25 per file and at most 250 units per line", () => {
    const inputs = list(201, (i) => `${i}f:1:${"a".repeat(244)}🦊end`);
    const lines = clippedLines(compact("rg -n x", inputs.join("\n")));
    expect(lines).toStrictEqual([
      ...list(200, (i) => `${`${i}f:1:`.padEnd(249, "a")}…`),
      "[1 more matches]",
    ]);
    expect(compact("rg -n x", `${grepText(25)}\n${grepText(5, "other")}`)).toBe(
      `${grepText(25)}\n${grepText(5, "other")}`,
    );
    const ordered = list(33, (i) => `${i + 1}:word`).join("\n");
    expect(compact("grep -n x", ordered)).toBe(
      `${list(25, (i) => `${i + 1}:word`).join("\n")}\n[8 more matches]`,
    );
  });

  test.each([
    "-c",
    "--count",
    "-l",
    "-L",
    "--files-with-matches",
    "--files-without-match",
    "--files",
    "-o",
    "--only-matching",
    "-q",
    "--json",
    "-Z",
    "-0",
  ])("B14: grep excludes %s", (flag) => {
    const output = grepText(32);
    expect(compact(`rg ${flag} x`, output)).toBe(output);
  });

  test(
    "B15: rewrites the same prefix independently of later exchanges",
    () => {
      assertHegel(propertySettings(), (tc) => {
        const counts = tc.draw(
          arrays(integers({ minValue: 0, maxValue: 125 }), { minSize: 2, maxSize: 8 }),
        );
        const first = tc.draw(sampledFrom(modes));
        const { assistant, result } = bashExchange(first.command, first.output, "first");
        const messages = [
          assistant,
          result,
          ...counts.flatMap((count, index) => {
            const [command, output] = tc.draw(
              sampledFrom(sampleOutputs(`content-${index}`, count)),
            );
            const exchange = bashExchange(command, output, String(index));
            return [exchange.assistant, exchange.result];
          }),
        ];
        const split = tc.draw(integers({ minValue: 2, maxValue: messages.length - 1 }));
        const prefix = structuredClone(messages.slice(0, split));
        const rewritten = rewrite(prefix);
        expect(rewritten[1]).not.toStrictEqual(result);
        expect(rewrite(structuredClone(messages)).slice(0, split)).toStrictEqual(rewritten);
      });
    },
    propertyTimeout(5000),
  );

  test.each([
    [
      "grep -Hn x file",
      { minValue: 30, maxValue: 105 },
      25,
      (count: number) => [24, `[${count - 25} more matches in file]`] as const,
      (values: Array<string>) => values.map((value, i) => `file:${i + 1}:${value}`),
      previewMatch,
      "preserve",
    ],
    [
      "git diff",
      { minValue: 101, maxValue: 140 },
      102,
      (count: number) => [count + 2, `[${count - 100} more changed lines in this file]`] as const,
      (values: Array<string>) => [
        "diff --git a/f b/f",
        `@@ -0,0 +1,${values.length} @@`,
        ...values.map((value) => `+${value}`),
      ],
      (line: string) => line,
      "preserve",
    ],
    [
      "git status",
      { minValue: 11, maxValue: 30 },
      12,
      (count: number) => [11, `[${count - 10} more]`] as const,
      (values: Array<string>) => [
        "On branch main",
        "Untracked files:",
        ...values.map((value) => `\t${value}`),
      ],
      previewStatus,
      "decline",
    ],
  ] as const)(
    "keeps non-format lines byte for byte and in order when compacting %s",
    (command, size, limit, marker, records, shorten, mixed) => {
      assertHegel(propertySettings(), (tc) => {
        const count = tc.draw(integers(size));
        const value = JSON.stringify(tc.draw(text())).replaceAll("\u009b", String.raw`\u009b`);
        const raw = tc.draw(arrays(text(), { minSize: 1, maxSize: 3 }));
        const lines = records(
          list(
            count,
            (i) => `${i}: matching line with colon-bearing text: ${JSON.stringify(value)}`,
          ),
        );
        const diagnostics = raw.map((diagnostic, i) => {
          const gap = tc.draw(integers({ minValue: 0, maxValue: lines.length }));
          const label = tc.draw(
            sampledFrom([`${i}:12`, `other:${i + 1}`, JSON.stringify(diagnostic)]),
          );
          const ansi = tc.draw(sampledFrom(["", "", "", "\u001b[31m", "\u009b32m"]));
          return [gap, `${label}:${ansi}${JSON.stringify(diagnostic)}`] as const;
        });
        const eligible = lines.slice(0, limit).map((line, index) => shorten(line, index));
        const shortened = [...eligible, ...list(lines.length - limit + 1, () => "")];
        const original = [...lines, ""];
        expect(compact(command, renderRows(original, []))).toBe(
          renderRows(shortened, [], marker(count)),
        );
        const withDiagnostics = renderRows(original, diagnostics);
        const expected = {
          preserve: renderRows(shortened, diagnostics, marker(count)),
          decline: withDiagnostics,
        };
        expect(compact(command, withDiagnostics)).toBe(
          expected[diagnosticOutcome(mixed, withDiagnostics)],
        );
      });
    },
    propertyTimeout(5000),
  );

  test("retains the truncation note byte for byte without counting it as grep output", () => {
    const note = "\n\n[Showing lines 1-40 of 50. Full output: /tmp/output]\n";
    const failedSave = "\n\n[Showing last 29 lines. Could not save the full output: disk full]\n";
    expect(compact("rg -n x", `${grepText(29)}${note}`)).toBe(`${grepText(29)}${note}`);
    expect(compact("rg -n x", `${grepText(29)}${failedSave}`)).toBe(`${grepText(29)}${failedSave}`);
    expect(compact("rg -n x", `${grepText(30)}${failedSave}`)).toBe(
      `${grepText(25)}\n[5 more matches in file]${failedSave}`,
    );
    expect(compact("rg -n x", `${grepText(30)}${note}`)).toBe(
      `${grepText(25)}\n[5 more matches in file]${note}`,
    );
  });
});
