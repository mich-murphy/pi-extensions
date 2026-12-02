import { describe, expect, test } from "vitest";
import { pathsReadByCommand } from "../shell-reads";
import { timeoutOverTenfold } from "./test-timeouts";

const cwd = "/repo";

function reads(command: string): ReadonlyArray<string> {
  return pathsReadByCommand(command, cwd).toSorted();
}

describe("pathsReadByCommand reports content reads", () => {
  test.each([
    ["head -n 40 AGENTS.md", ["/repo/AGENTS.md"]],
    ["tail -20 .agents/skills/x/SKILL.md", ["/repo/.agents/skills/x/SKILL.md"]],

    ["sed -n -e 1,20p AGENTS.md", ["/repo/AGENTS.md"]],
    ["awk 'NR<10' AGENTS.md", ["/repo/AGENTS.md"]],
    ["nl -ba AGENTS.md", ["/repo/AGENTS.md"]],

    ["grep -e x -e y AGENTS.md", ["/repo/AGENTS.md"]],
    ["cat < AGENTS.md", ["/repo/AGENTS.md"]],
    ["cat 2>/dev/null AGENTS.md", ["/repo/AGENTS.md"]],
    ["cat 2024-notes.md", ["/repo/2024-notes.md"]],

    ["cd -P -- web && cat AGENTS.md", ["/repo/web/AGENTS.md"]],
    ["cd -LP web && cat AGENTS.md", ["/repo/web/AGENTS.md"]],

    ["cd web && diff <(cat AGENTS.md) public.txt", ["/repo/web/AGENTS.md", "/repo/web/public.txt"]],

    ["env LC_ALL=C cat AGENTS.md", ["/repo/AGENTS.md"]],

    ['for p in AGENTS.md; do cat "${p}"; done', ["/repo/AGENTS.md"]],
  ])("%s", (command, expected) => {
    expect(reads(command)).toStrictEqual(expected.toSorted());
  });
});

describe("pathsReadByCommand ignores commands that print no file content", () => {
  test.each([
    "rg --files -g AGENTS.md",
    "rg -l pr-landing AGENTS.md",
    "grep -c x AGENTS.md",
    "grep -q x AGENTS.md",

    "awk -i inplace '{print}' AGENTS.md",

    "cat <<'EOF' > notes.txt\ncat AGENTS.md\nEOF",
    "cat -",
  ])("%s", (command) => {
    expect(reads(command)).toStrictEqual([]);
  });

  test.each([
    'for p in AGENTS.md; do cat "$p/public.txt"; done',

    "cd web extra && cat AGENTS.md",

    "cd -- - && cat AGENTS.md",
    'for p in public.txt AGENTS.md; do cd web; cat "$p"; done',
  ])("skips unresolved paths: %s", (command) => {
    expect(reads(command)).toStrictEqual([]);
  });

  test.each(["for p in AGENTS.md; do while test true; do cat public.txt; done; done"])(
    "does not confuse enclosing loop bindings: %s",
    (command) => {
      expect(reads(command)).toStrictEqual(["/repo/public.txt"]);
    },
  );

  test.each(['for p in AGENTS.md; do p="$OTHER"; cat "$p"; done'])(
    "skips a reassigned or temporarily shadowed loop binding: %s",
    (command) => {
      expect(reads(command)).toStrictEqual([]);
    },
  );

  test.each(['for f in AGENTS.md; do g=$f; cat "$g"; done'])(
    "documented unsupported form is not detected: %s",
    (command) => {
      expect(reads(command)).toStrictEqual([]);
    },
  );

  test("assignment to another variable leaves the loop binding usable", () => {
    expect(reads('for p in AGENTS.md; do q=public.txt; cat "$p"; done')).toStrictEqual([
      "/repo/AGENTS.md",
    ]);
  });

  test("a heredoc body is data unless it feeds a shell", () => {
    expect(reads("cat <<EOF\nAGENTS.md\nEOF")).toStrictEqual([]);
    expect(reads("bash <<EOF\ncat AGENTS.md\nEOF")).toStrictEqual(["/repo/AGENTS.md"]);
  });

  test("a dynamic cd stops relative paths from resolving", () => {
    expect(reads('cd "$DIR" && cat AGENTS.md')).toStrictEqual([]);
    expect(reads('cd "$DIR" && cat /abs/AGENTS.md')).toStrictEqual(["/abs/AGENTS.md"]);
  });

  test("tolerates malformed input", () => {
    for (const command of ["cat 'AGENTS.md", "echo $(", 'cat "x', "for p in", "done", "(((", ""]) {
      expect(() => pathsReadByCommand(command, cwd)).not.toThrow();
    }
  });
});

describe("pathsReadByCommand follows bash scoping and expansion", () => {
  test.each([
    ["ksh -c 'cat AGENTS.md'", ["/repo/AGENTS.md"]],
    ["mksh -c 'cat AGENTS.md'", ["/repo/AGENTS.md"]],
    ["ash -c 'cat AGENTS.md'", ["/repo/AGENTS.md"]],
  ])("%s", (command, expected) => {
    expect(reads(command)).toStrictEqual(expected.toSorted());
  });

  test.each(["command -v cat AGENTS.md", "command -V cat AGENTS.md"])("%s only describes", (c) => {
    expect(reads(c)).toStrictEqual([]);
  });
});

describe("pathsReadByCommand known limits (fail-open)", () => {
  test.each(["cat $'AGENTS.md'"])("%s", (command) => {
    expect(reads(command)).toStrictEqual([]);
  });

  test.each([
    ["rg pattern .", ["/repo"]],

    ["sed 'r AGENTS.md' other.txt", ["/repo/other.txt"]],
  ])("%s", (command, expected) => {
    expect(reads(command)).toStrictEqual(expected);
  });
});

describe("pathsReadByCommand reads plain file readers", () => {
  test.each([
    "paste -d, AGENTS.md",

    "column -t AGENTS.md",
    "fmt -w 60 AGENTS.md",
    "expand -t 4 AGENTS.md",

    "pr -h title AGENTS.md",

    "hexdump -C AGENTS.md",

    "dd if=AGENTS.md of=/dev/stdout bs=1k 2>/dev/null",
  ])("%s", (command) => {
    expect(reads(command)).toContain("/repo/AGENTS.md");
  });

  test.each(["echo x | sort -u | uniq -c"])("%s", (command) => {
    expect(reads(command).filter((path) => path.endsWith("AGENTS.md"))).toStrictEqual([]);
  });
});

describe("pathsReadByCommand bounds pathological input", () => {
  test("a command of exactly the README's documented 100,000 characters is analysed; one more fails open", () => {
    const read = "cat AGENTS.md;";
    const atLimit = `${read}${" ".repeat(100_000 - read.length)}`;
    expect(reads(atLimit)).toStrictEqual(["/repo/AGENTS.md"]);
    expect(reads(`${atLimit} `)).toStrictEqual([]);
  });

  test(
    "a worst-case cd chain is bounded by the path cap, not by elapsed time",
    { timeout: timeoutOverTenfold(15_000, 550) },
    () => {
      const chain = "cd a;".repeat(2039);
      expect(reads(`cd ab; ${chain} cat AGENTS.md`)).toStrictEqual([
        `/repo/ab/${"a/".repeat(2039)}AGENTS.md`,
      ]);
      expect(reads(`cd abc; ${chain} cat AGENTS.md`)).toStrictEqual([]);
      expect(reads(`${"cd a;".repeat(19_990)} cat AGENTS.md`)).toStrictEqual([]);
    },
  );
});
