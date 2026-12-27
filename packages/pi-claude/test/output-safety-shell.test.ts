import { describe, expect, test } from "vitest";
import { inspectBashCommand } from "../output-safety";

describe("shell execution versus data", () => {
  test.each([
    "cat <<-'EOF'\n\tcat $(which node)\n\tEOF",
    "cat <<'EOF' | {\ncat $(which node)\nEOF\ncat; }",
    "{ cat <<'EOF'; }\ncat $(which node)\nEOF",
    "(cat <<'EOF')\ncat $(which node)\nEOF",

    'env { cat "$(which node)"',

    "# cat $(which node)\necho safe",

    "cat <<EOF\n\\$(cat $(which node))\nEOF",
    "cat <<'EOF'\n$(cat $(which node))\nEOF\necho safe",

    "cat 'literal'\"$(echo '$(which node)')\"",
  ])("allows inert data: %s", (command) => {
    expect(inspectBashCommand(command)).toBeUndefined();
  });

  test.each([
    'if { cat "$(which node)"; }; then :; fi',
    '{ echo }; cat "$(which node)"; }',
    '{ { true; }; true; }; cat "$(which node)"',
    'cat "$({ which node; })"',
    "cat <<'EOF' | {\nsafe\nEOF\ncat \"$(which node)\"; }",

    'cat <<$"EOF"\ncat $(which node)\nEOF',
    "cat <<$'E\\x4fF'\nsafe\nEOF",
    "cat <<$(which node)\nsafe\n$(which node)",

    'cat "$((1 + $(which node)))"',

    'cat 0< "$(command -v node)"',
    '2>/tmp/err cat "$(which node)"',
    '< "$(which node)" cat',

    "cat $( (echo ignored); which node)",

    '"cat" "$(command -v node)"',

    "cat <<EOF\n'$(cat $(which node))'\nEOF",

    "cat $(printf '%s' \"$(which node)\")",

    'cat\\\n "$(which node)"',
    "cat <<E\\\nOF\n$(cat $(which node))\nEOF",
    "cat <<EOF\nEO\\\nF\ncat $(which node)",
  ])("blocks executable substitutions: %s", (command) => {
    expect(inspectBashCommand(command)).toContain('file "$(which COMMAND)"');
  });

  test.each([
    'true && \\\n  cat "$(which node)"',
    '\\\n cat "$(which node)"',
    'env \\\n cat "$(which node)"',
    'cat < \\\n "$(which node)"',
  ])("blocks a cat that follows a line continuation: %s", (command) => {
    expect(inspectBashCommand(command)).toContain('file "$(which COMMAND)"');
  });

  test.each([
    'cat <(true) "$(which node)"',
    'cat >(true) "$(which node)"',
    'cat < <(true) "$(which node)"',
    'echo "`head -n 1 < <(printf ok)`"; cat "$(which node)"',
    'echo `head -n 1 <notes.txt`; cat "$(which node)"',
    'cat 2>|>(true) "$(which node)"',
    'X=<(true) cat "$(which node)"',
    'cat "$(echo <(which node))"',
    'cat "$(head -n 1 < <(which node))"',
    'cat < <(cat "$(which node)")',
    'echo <(which node) <(cat "$(which node)")',
  ])("blocks a cat with a process substitution argument: %s", (command) => {
    expect(inspectBashCommand(command)).toContain('file "$(which COMMAND)"');
  });

  test("reads an unfinished process substitution to its end", () => {
    expect(inspectBashCommand(">( $(which node) | 2 >(")).toBeUndefined();
    expect(inspectBashCommand('>( $(which node) | 2 >(cat "$(which node)"')).toContain(
      'file "$(which COMMAND)"',
    );
  });

  test.each([
    "cat <(which node)",
    "cat < <(which node)",
    "< <(command -v node) cat",
    "diff <(true) >(true)",
    'echo <(true) cat "$(which node)"',
    'cat "${| which node; REPLY=notes.txt; }"',
  ])("allows a process substitution that passes no discovered path: %s", (command) => {
    expect(inspectBashCommand(command)).toBeUndefined();
  });

  test.each(['cat <<< "$(which node)"', 'cat - <(true) <<< "$(which node)"'])(
    "allows a here-string, which passes the path as text: %s",
    (command) => {
      expect(inspectBashCommand(command)).toBeUndefined();
    },
  );

  test.each([
    'cat <<< "$(cat "$(which node)")"',
    'cat "$(cat <<< "$(which node)")"',
    'cat "$(head -n 1 <<< "$(which node)")"',
  ])("blocks a cat of an executable around a here-string: %s", (command) => {
    expect(inspectBashCommand(command)).toContain('file "$(which COMMAND)"');
  });

  test("strips leading tabs from a heredoc delimiter line only for <<-", () => {
    expect(inspectBashCommand("cat <<'EOF'\n\tEOF\ncat \"$(which node)\"\nEOF")).toBeUndefined();
    expect(inspectBashCommand("cat <<-'EOF'\n\tEOF\ncat \"$(which node)\"")).toContain(
      'file "$(which COMMAND)"',
    );
  });

  test.each([
    'echo ${ cat "$(which node)"; }',
    'echo ${| cat "$(which node)"; }',
    "cat ${ which node; }",
    'echo "${ cat "$(which node)"; }"',
    'echo "${ tool=${TOOL:-node}; cat "$(which "$tool")"; }"',
    'echo "${ { true; }; cat "$(which node)"; }"',
    'echo "${ echo }; cat "$(which node)"; }"',
    'echo "${ "fi" }; cat "$(which node)"; }"',
    'cat "$(echo ${| which node; })"',
    'echo "${ tool=${TOOL:-node}; which "$tool"; }"; cat "$(which node)"',
    'echo "${ if true; then true; fi }"; cat "$(which node)"',
  ])("blocks a cat inside a bash 5.3 command substitution: %s", (command) => {
    expect(inspectBashCommand(command)).toContain('file "$(which COMMAND)"');
  });

  test("ends a bash 5.3 command substitution at its own brace", () => {
    expect(
      inspectBashCommand('echo "${ tool=${TOOL:-node}; which "$tool"; }"; cat notes.txt'),
    ).toBeUndefined();
  });

  test.each([
    ["command substitutions", "$(", ")"],
    ["subshells", "(", ")"],
  ])("refuses %s nested past the depth limit instead of exempting them", (_kind, open, close) => {
    const nested = (depth: number) => `echo ${open.repeat(depth)}x${close.repeat(depth)}`;
    expect(inspectBashCommand(nested(100))).toBeUndefined();
    expect(inspectBashCommand(nested(101))).toContain('file "$(which COMMAND)"');
  });
});
