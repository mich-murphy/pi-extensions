import { describe, expect, test } from "vitest";
import { inspectBashCommand } from "../output-safety";

describe("shell execution versus data", () => {
  test.each([
    "cat <<-'EOF'\n\tcat $(which node)\n\tEOF",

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
    ["command substitutions", "$(", ")"],
    ["subshells", "(", ")"],
  ])("refuses %s nested past the depth limit instead of exempting them", (_kind, open, close) => {
    const nested = (depth: number) => `echo ${open.repeat(depth)}x${close.repeat(depth)}`;
    expect(inspectBashCommand(nested(100))).toBeUndefined();
    expect(inspectBashCommand(nested(101))).toContain('file "$(which COMMAND)"');
  });
});
