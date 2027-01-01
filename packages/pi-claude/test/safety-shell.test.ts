import { describe, expect, test } from "vitest";
import { inspectBashCommand } from "../output-safety";
import { refusal } from "./safety-oracles";

describe("Inspecting Bash commands", () => {
  const discoveries = [
    "$(which x)",
    "$(command\t-v z)",
    "`command  -v q`",
    "$(  which\ty)",
    "$( command -v  node)",
    "`which a b`",
    "` command -v y`",
  ];
  const separators = [";", "&&", "|", "\n", " ; ", "\n\n", "||"];

  const gaps = ["", " ", " -n ", " 2>/dev/null "];
  const prefixes = ["", "echo hi; "];

  test.each(discoveries)(
    "refuses %j as a cat operand across spaces, options and redirects",
    (discovery) => {
      for (const prefix of prefixes) {
        for (const gap of gaps) {
          for (const quote of ["", '"']) {
            expect(inspectBashCommand(`${prefix}cat ${gap}${quote}${discovery}${quote}`)).toBe(
              refusal,
            );
          }
        }
      }
    },
  );

  test.each(separators)("allows discovery after the separate-command delimiter %j", (separator) => {
    for (const discovery of discoveries) {
      for (const prefix of prefixes) {
        for (const gap of gaps) {
          expect(
            inspectBashCommand(`${prefix}cat${gap}${separator}${gap}${discovery}`),
          ).toBeUndefined();
        }
      }
    }
  });

  test.each([
    ["cat $(printf '%s' \"$(which node)\")", refusal],
    ["cat <<EOF\n'$(cat $(which node))'\nEOF", refusal],
    ["cat <<-'EOF'\n\tcat $(which node)\n\tEOF", undefined],
    ["cat <<'EOF' | {\ncat $(which node)\nEOF\ncat; }", undefined],
    ["{ cat <<'EOF'; }\ncat $(which node)\nEOF", undefined],
    ["(cat <<'EOF')\ncat $(which node)\nEOF", undefined],
    ['env { cat "$(which node)"', undefined],
    ["# cat $(which node)\necho safe", undefined],
    ['cat\\\n "$(which node)"', refusal],
    ["cat <<EOF\n\\$(cat $(which node))\nEOF", undefined],
    ["cat <<'EOF'\n$(cat $(which node))\nEOF\necho safe", undefined],
    ["cat 'literal'\"$(echo '$(which node)')\"", undefined],
    ['if { cat "$(which node)"; }; then :; fi', refusal],
    ['{ echo }; cat "$(which node)"; }', refusal],
    ['{ { true; }; true; }; cat "$(which node)"', refusal],
    ['cat "$({ which node; })"', refusal],
    ["cat <<'EOF' | {\nsafe\nEOF\ncat \"$(which node)\"; }", refusal],
    ['cat <<$"EOF"\ncat $(which node)\nEOF', refusal],
    ["cat <<$'E\\x4fF'\nsafe\nEOF", refusal],
    ["cat <<$(which node)\nsafe\n$(which node)", refusal],
    ['cat "$((1 + $(which node)))"', refusal],
    ["cat $( (echo ignored); which node)", refusal],
    ['"cat" "$(command -v node)"', refusal],
    ["cat <<E\\\nOF\n$(cat $(which node))\nEOF", refusal],
    ["cat <<EOF\nEO\\\nF\ncat $(which node)", refusal],
    ['true && \\\n  cat "$(which node)"', refusal],
    ['\\\n cat "$(which node)"', refusal],
    ['env \\\n cat "$(which node)"', refusal],
    ['cat < \\\n "$(which node)"', refusal],
    ["cat <<'EOF'\n\tEOF\ncat \"$(which node)\"\nEOF", undefined],
    ["cat <<-'EOF'\n\tEOF\ncat \"$(which node)\"", refusal],
  ] as const)("respects shell quoting and groups: %j", (command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    ['< "$(which node)" cat', refusal],
    ['2>/tmp/err cat "$(which node)"', refusal],
    ['cat 0< "$(command -v node)"', refusal],
    ['cat <(true) "$(which node)"', refusal],
    ['cat >(true) "$(which node)"', refusal],
    ['cat < <(true) "$(which node)"', refusal],
    ['echo "`head -n 1 < <(printf ok)`"; cat "$(which node)"', refusal],
    ['echo `head -n 1 <notes.txt`; cat "$(which node)"', refusal],
    ['cat 2>|>(true) "$(which node)"', refusal],
    ['X=<(true) cat "$(which node)"', refusal],
    ['cat "$(echo <(which node))"', refusal],
    ['cat "$(head -n 1 < <(which node))"', refusal],
    ['cat < <(cat "$(which node)")', refusal],
    ['echo <(which node) <(cat "$(which node)")', refusal],
    ["cat <(which node)", undefined],
    ["cat < <(which node)", undefined],
    ["< <(command -v node) cat", undefined],
    ["diff <(true) >(true)", undefined],
    ['echo <(true) cat "$(which node)"', undefined],
    ['cat "${| which node; REPLY=notes.txt; }"', undefined],
    ['cat <<< "$(which node)"', undefined],
    ['cat - <(true) <<< "$(which node)"', undefined],
    ['cat <<< "$(cat "$(which node)")"', refusal],
    ['cat "$(cat <<< "$(which node)")"', refusal],
    ['cat "$(head -n 1 <<< "$(which node)")"', refusal],
    [">( $(which node) | 2 >(", undefined],
    ['>( $(which node) | 2 >(cat "$(which node)"', refusal],
  ] as const)(
    "distinguishes redirection, process substitution and here-string roles: %j",
    (command, expected) => {
      expect(inspectBashCommand(command)).toBe(expected);
    },
  );

  test.each([
    ['echo ${ cat "$(which node)"; }', refusal],
    ['echo ${| cat "$(which node)"; }', refusal],
    ["cat ${ which node; }", refusal],
    ['echo "${ cat "$(which node)"; }"', refusal],
    ['echo "${ tool=${TOOL:-node}; cat "$(which "$tool")"; }"', refusal],
    ['echo "${ { true; }; cat "$(which node)"; }"', refusal],
    ['echo "${ echo }; cat "$(which node)"; }"', refusal],
    ['echo "${ "fi" }; cat "$(which node)"; }"', refusal],
    ['cat "$(echo ${| which node; })"', refusal],
    ['echo "${ tool=${TOOL:-node}; which "$tool"; }"; cat "$(which node)"', refusal],
    ['echo "${ if true; then true; fi }"; cat "$(which node)"', refusal],
    ['echo "${ tool=${TOOL:-node}; which "$tool"; }"; cat notes.txt', undefined],
    ['cat "${| which node; REPLY=notes.txt; }"', undefined],
  ] as const)("recognizes Bash command and REPLY substitution scopes: %j", (command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    ['cat < "$(which __pi_fixture_10)"', refusal],
    ["cat -n 0< $(command -p -v __pi_fixture_31)", refusal],
    ['00< `command -v __pi_fixture_9999` cat -- 00< "${TMPDIR:?}/pi-fixture-input"', refusal],
    ['cat 0< "$(which __pi_fixture_10)" 0< "${TMPDIR:?}/pi-fixture-input"', refusal],
    ['cat < "${TMPDIR:?}/pi-fixture-input" < "$(which __pi_fixture_10)"', refusal],
    ['cat > "$(which __pi_fixture_10)"', undefined],
    ["cat -n 1> $(command -p -v __pi_fixture_31)", undefined],
    ["cat -- 2> `command -v __pi_fixture_9999`", undefined],
    ['cat 17> "$(which __pi_fixture_10)"', undefined],
    ['cat < "${TMPDIR:?}/pi-fixture-input"; printf \'%s\' "$(which __pi_fixture_10)"', undefined],
    [
      "cat -n 0< \"${TMPDIR:?}/pi-fixture-input\" && printf '%s' $(command -p -v __pi_fixture_31)",
      undefined,
    ],
    [
      "cat -- 00< \"${TMPDIR:?}/pi-fixture-input\"\nprintf '%s' `command -v __pi_fixture_9999`",
      undefined,
    ],
  ] as const)("only opens discovery as a cat input operand: %j", (command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    [
      "read-write redirection",
      'cat <> "$(which __pi_fixture_10)"',
      'cat > "$(which __pi_fixture_10)"',
    ],
    [
      "path-qualified cat",
      '/fixture/bin/cat "$(which __pi_fixture_10)"',
      "/fixture/bin/cat notes.txt",
    ],
    [
      "path-qualified which",
      'cat "$(/fixture/bin/which __pi_fixture_10)"',
      'printf "%s" "$(/fixture/bin/which __pi_fixture_10)"',
    ],
    ["append redirection", 'cat < "$(which __pi_fixture_10)"', 'cat >> "$(which __pi_fixture_10)"'],
    [
      "empty quoted here-document delimiter",
      'cat <<DOC\n$(cat "$(which __pi_fixture_10)")\nDOC\n',
      "cat <<''\n$(cat \"$(which __pi_fixture_10)\")\n\n",
    ],
  ])(
    "distinguishes a readable discovery target from its near miss for %s",
    (_case, denied, allowed) => {
      expect(inspectBashCommand(denied)).toBe(refusal);
      expect(inspectBashCommand(allowed)).toBeUndefined();
    },
  );

  test.each([
    ["substitution", "$(", ")"],
    ["group", "(", ")"],
  ])("limits nested %ss to one hundred levels", (_name, open, close) => {
    expect(inspectBashCommand(`echo ${open.repeat(100)}x${close.repeat(100)}`)).toBeUndefined();
    expect(inspectBashCommand(`echo ${open.repeat(101)}x${close.repeat(101)}`)).toBe(refusal);
  });

  test.each([
    [1, "fixture", 0],
    [6, "fixture", 0],
    [1, "$((1 + 2))", 1],
    [6, "$((1 + 2))", 1],
  ])(
    "shares the nesting budget across %i groups and a here-document ending in %s",
    (groups, inner, innerDepth) => {
      const withDepth = (depth: number) => {
        const substitutions = depth - groups - innerDepth;
        return `${"( ".repeat(groups)}cat <<DOC\n${"$(printf '%s' ".repeat(substitutions)}${inner}${")".repeat(substitutions)}\nDOC\n${" )".repeat(groups)}`;
      };
      expect(inspectBashCommand(withDepth(100))).toBeUndefined();
      expect(inspectBashCommand(withDepth(101))).toBe(refusal);
    },
  );

  test.each([
    ['cat "$((which + (731)))"', undefined],
    ['echo "$((1 + $(cat $(which x))))"', refusal],
    ["{ cat $(command\t-v z); }", refusal],
    ["'{' cat $(command\t-v z)", undefined],
    ["cat <<$'ABFC'\ncat $(which x)\nABFC", undefined],
    ["cat <<$'ABFC'\ncat $(which x)\nABFC\ncat $(which x)", refusal],
  ] as const)(
    "distinguishes arithmetic, braces and ANSI-C delimiters from shell execution: %j",
    (command, expected) => {
      expect(inspectBashCommand(command)).toBe(expected);
    },
  );

  test.each([
    ["<<", "", "'", "$(which __pi_fixture_3)"],
    ["<<-", "\t", "$'", "$(command -p -v __pi_fixture_90)"],
    ["<<", "", "$'", "`command -v __pi_fixture_88`"],
    ["<<-", "\t", "'", "$(which __pi_fixture_9876)"],
  ])(
    "drains two %s documents with indentation %j, quote %j and discovery %j",
    (redirect, indent, quote, discovery) => {
      const command = (secondDelimiter: string, secondBody: string) =>
        `cat ${redirect}${quote}FIRST17' ${redirect}${secondDelimiter}\n${indent}cat ${discovery}\n${indent}FIRST17\n${indent}${secondBody}\n${indent}SECOND17`;
      expect(inspectBashCommand(command(`${quote}SECOND17'`, `cat ${discovery}`))).toBeUndefined();
      expect(
        inspectBashCommand(command(`${quote}SECOND17'`, `'$( cat "${discovery}" )'`)),
      ).toBeUndefined();
      expect(inspectBashCommand(command("SECOND17", `'$( cat "${discovery}" )'`))).toBe(refusal);
      expect(inspectBashCommand(command("SECOND17", `'$( ca\\\nt "${discovery}" )'`))).toBe(
        refusal,
      );
      expect(inspectBashCommand(command('$"SECOND17"', `cat ${discovery}`))).toBe(refusal);
    },
  );

  test("allows the archived bulk PR-body command because its heredoc prose is data", () => {
    const command = `set -u; S=/private/tmp/claude-501/-Users-me-dev-pi-extensions/00000000-0000-4000-8000-000000000000/scratchpad; mkdir -p $S
GATE='- Local \`nix develop -c npm run check\` on the stack top exited 0: fmt, lint, tsc, rust, coverage (124 files, 2347 passed, 2 skipped), fallow dead-code, dupes and health, and markdownlint.'
SDK='## Claude Agent SDK upgrade evidence

Not applicable: SDK pin unchanged.'
BOX='- [x] \`npm run check\` passed, including the whole-repo Fallow gate (\`npm run fallow\`). It holds every extension to the dead-code, duplication, and complexity limits, not only the packages this PR touches, and findings were fixed rather than suppressed.'
cat > $S/149.txt <<EOF
## Summary

Fixes a content-loss bug in pi-web-tools HTML conversion and adds Hegel properties for the remaining web-tools audit items (M3, M4, M6, M7). Base of stack #153 (#149 → #152).

**Bug:** linkedom's \\\`parseHTML()\\\` makes the *first* element the document element when the input has no \\\`<html>\\\` element, and cuts later siblings and text off from it. The readable-root fallback then returned only that element:
- \\\`<script>M</script><p>hi there</p>\\\` returned \\\`M\\\` (raw script text leaked) and lost \\\`hi there\\\`;
- \\\`<!doctype html><title>T</title><p>hi</p>\\\`, a valid HTML5 page, returned only \\\`T\\\`;
- \\\`<p>a</p><p>b</p>\\\` returned only \\\`a\\\`.

**Fix (\\\`html.ts\\\`):** when the parsed root is not \\\`html\\\`, the input is parsed again inside a full document shell. Input that already has an \\\`<html>\\\` root, or has no elements at all, parses exactly as before. Found by a Hegel fuzz property.

**Tests:**
- \\\`html.test.ts\\\`: regression table for the five shapes above.
- \\\`html-properties.test.ts\\\`: random trees (depth ≤ 6, bare or wrapped, optional leading script/style) convert or fail only with \\\`EmptyHtmlDocument\\\`/\\\`HtmlConversionFailed\\\`, never leak script text, and keep a visible paragraph when no \\\`div\\\` competes for the readable root.
- \\\`content-properties.test.ts\\\`: content-type parsing and MIME classification (case/whitespace-insensitive, \\\`text/*\\\`, \\\`+xml\\\`, \\\`+json\\\`), total text decoding, and \\\`readResponseBodyWithLimit\\\` under random chunking (exact prefix, \\\`truncated\\\` iff over the cap, never over the cap).
- \\\`selector-properties.test.ts\\\`: \\\`compileSelector\\\`/\\\`compileSelectorSet\\\` agree with linkedom \\\`Element.matches\\\` on random elements and selectors.

## Validation

- Regressions fail on the old \\\`html.ts\\\` (all five cases) and pass with the fix.
- Mutation checks against the final tests: removing the re-parse, the symptom-only guard, dropping \\\`script\\\` from the raw-text list, and 14 M3/M4/M6 mutants all fail.
$GATE
- CI on the exact head \\\`635c47a\\\`: https://github.com/mich-murphy/pi-extensions/actions/runs/42588716958 (success).

$BOX

$SDK
EOF
cat > $S/150.txt <<EOF
## Summary

Adds Hegel properties for the pi-claude audit items deferred from #145. No source change; no bugs found. Layer 2 of stack #153; base is #149.

- \\\`output-safety-properties\\\`: sanitizing is idempotent, safe input is unchanged, text over the binary/base64 thresholds is quarantined with a bounded notice, non-bash and non-toolResult messages pass through by reference, and the \\\`cat\\\` + \\\`which\\\`/\\\`command -v\\\` guard blocks exactly when no separator intervenes.
- \\\`models-properties\\\`: \\\`claude/\\\` prefixes and \\\`-yyyymmdd\\\` suffixes don't change cache minimums, \\\`undatedModelId\\\` is idempotent, and non-keys (including \\\`Object.prototype\\\` names) return undefined.
- \\\`sdk-version-properties\\\`: version comparison agrees with tuple order, is irreflexive and antisymmetric, parses versions embedded in noise, and rejects components above 2^53.
- \\\`sdk-usage-parse-properties\\\`: usage windows are unique case-insensitively (first wins), ordered with model-scoped windows last, utilization outside [0,100] fails, and reset dates match a \\\`Date\\\` calendar oracle.
- \\\`validation-recovery-properties\\\`: the reason is total over unknown input, bounded, and never echoes input values.
- \\\`sdk-messages-properties\\\`: usage folding keeps the last reported value per field, turn totals never inherit a per-call cache-write split, and limit lookup ignores date suffixes and rejects invalid values.
- \\\`deferred-tools-properties\\\`: SDK tool names are distinct, within 64 characters and the allowed charset, independent of registration order, and round-trip to the exact Pi name (including case and Unicode-normalization near-collisions).

## Validation

- Every property was mutation-checked against its final test file (about 45 mutants, all killed). One mutant (\\\`>= 8\\\` → \\\`>= 9\\\` control characters) is equivalent: inputs under 4096 characters return early, and the 0.002 ratio already forces at least 9.
$GATE
- CI on the exact head \\\`f345705\\\`: https://github.com/mich-murphy/pi-extensions/actions/runs/42588727643 (success).

$BOX

$SDK
EOF
cat > $S/151.txt <<EOF
## Summary

Widens pi-comms state and adapter properties (audit items deferred from #146). No source change; no bugs found. Layer 3 of stack #153; base is #150.

- \\\`state-properties.test.ts\\\`: message sizes now vary across the 1300-byte inbox limit (limit−1, limit, limit+1, multibyte content), checked against a byte-count oracle, so the byte-limit branch is actually exercised.
- \\\`adapter-properties.test.ts\\\` (new; replaces the property in \\\`adapter-client.test.ts\\\`):
  - permission checks interact with hostile control content (C0, C1, OSC, CSI) in names and every config field;
  - \\\`visibleText\\\` escapes code points 0–12287 and those sequences, with no ESC or C1 in the output;
  - every tool renderer keeps lines within the width and emits no ESC/C1 (apart from pi-tui's own SGR resets) for arbitrary args, results and widths 10–200.

Finding, not changed here: \\\`visibleText\\\` does not neutralise bidi controls (U+202A–202E, U+2066–2069). The tests assert only what the module promises.

## Validation

- Mutation checks against the final tests: inbox limit \\\`>\\\` → \\\`>=\\\`, C1 range bound, \\\`startsWith\\\` machine-id match, and dropping \\\`visibleText\\\` from previews all fail.
$GATE
- CI on the exact head \\\`9986a30\\\`: https://github.com/mich-murphy/pi-extensions/actions/runs/42588737875 (success).

$BOX

$SDK
EOF
cat > $S/152.txt <<EOF
## Summary

Adds Hegel properties for pi-skill-toggle legacy state migration (deferred from #144). No source change; no bugs found. Top of stack #153; base is #151.

- v4/v5 \\\`resources\\\` entries and v6 \\\`overrides\\\` load to the toggles a legacy-meaning table predicts, and stay the same after a v7 save and reload.
- A malformed entry or container fails with \\\`ToggleStateMalformed\\\` carrying the path and key; entries are never skipped silently.
- Integer versions below 4 load as empty toggles; versions above 7 give \\\`ToggleStateTooNew\\\` with the exact version and path; fractional or non-number versions are malformed.

## Validation

- Nine mutations of \\\`state.ts\\\` (v6 field swap, inverted \\\`enabled\\\`, skipped malformed entries, shifted version bounds, dropped integer and container checks) all fail against the final test.
$GATE
- CI on the exact head \\\`4c83364\\\`: https://github.com/mich-murphy/pi-extensions/actions/runs/42588749143 (success).

$BOX

$SDK
EOF
cd /Users/me/dev/pi-extensions
for n in 149 150 151 152; do for i in 1 2 3; do gh pr edit $n --body-file $S/$n.txt >/dev/null 2>&1 && { echo "#$n body updated"; break; } || sleep 5; done; cp $S/$n.txt .agents/tasks/evidence/99-parent/19-pr-$n-body.txt; done
rm -f $S/14*.txt $S/15*.txt
for n in 149 150 151 152; do gh pr view $n --json number,state,isDraft,mergeable,mergeStateStatus,headRefOid -q '"#\\(.number) \\(.state) draft=\\(.isDraft) \\(.mergeable) \\(.mergeStateStatus) \\(.headRefOid[0:7])"'; done
gh pr view 148 --json number,state,mergeable,mergeStateStatus -q '"#\\(.number) \\(.state) \\(.mergeable) \\(.mergeStateStatus)"'
git fetch -q origin; echo "main local=$(git rev-parse --short HEAD) origin=$(git rev-parse --short origin/main)"; git status --short`;
    expect(inspectBashCommand(command)).toBeUndefined();
  });
});

describe("Inspecting Bash command wrappers", () => {
  const operand = 'cat "$(which node)"';

  test.each([
    ["command -p --", refusal],
    ["env --ignore-environment --", refusal],
    ["env -u cat", refusal],
    ["env --unset=cat", refusal],
    ["env --unset cat -- X=1", refusal],
    ["sudo -n -u cat", refusal],
    ["sudo -g cat --", refusal],
    ["sudo -E -H --", refusal],
    ["/bin/env -i", refusal],
    ["exec -a cat --", refusal],
    ["exec -c -l", refusal],
    ["env -S", undefined],
    ["time -p ! env -i", refusal],
    ["time -p X=1 command -- env -i", refusal],
    ["time -p command -- time X=1", undefined],
    [String.raw`ti\me -p X="1"`, undefined],
  ] as const)("applies the declared wrapper option grammar to %j", (prefix, expected) => {
    expect(inspectBashCommand(`${prefix} ${operand}`)).toBe(expected);
  });

  test.each([
    ['cat "$(command -V node)"', undefined],
    ['cat "$(env -i command -v node)"', refusal],
    ['cat "$(command -p -v node)"', refusal],
  ] as const)("distinguishes wrapper discovery options in %j", (prefix, expected) => {
    expect(inspectBashCommand(prefix)).toBe(expected);
  });

  test.each([
    ["command --", refusal],
    ["env -i", refusal],
    ["sudo -n", refusal],
    ["/usr/bin/env -i", refusal],
    ["/usr/bin/sudo -n", refusal],
    ["command -- env -i sudo -n", refusal],
    ["env -i command --", refusal],
    ["sudo -n env -i", refusal],
    ["nohup --", refusal],
    ["/usr/bin/nohup --", refusal],
    ["command -v", undefined],
    ["command -V", undefined],
    ["command -pv", undefined],
    ["command --unknown", undefined],
    ["env --split-string", undefined],
    ["env --unknown", undefined],
    ["sudo -s", undefined],
    ["sudo -i", undefined],
    ["sudo -e", undefined],
    ["sudo -l", undefined],
    ["sudo -v", undefined],
    ["sudo --unknown", undefined],
    ["sudo -nu", undefined],
    ["constructor -n", undefined],
    ["toString -n", undefined],
    ["__proto__ -n", undefined],
    ["/tmp/env -i", undefined],
    ["/usr/bin/command --", undefined],
  ] as const)("recognizes only supported wrappers and paths: %j", (value, expected) => {
    expect(inspectBashCommand(`${value} ${operand}`)).toBe(expected);
  });

  test.each([
    ["time X=1", refusal],
    ['time X="1"', refusal],
    ["time X='1'", refusal],
    ["time !", refusal],
    ["time -p X=1", refusal],
    ['time -p X="1"', refusal],
    ["time -p !", refusal],
    ["time time -p X=1", refusal],
    ["if time -p X=1", refusal],
    ['"time" X=1', undefined],
    ["'time' !", undefined],
    ["/usr/bin/time -p X=1", undefined],
    ["/bin/time !", undefined],
    ["command -- time X=1", undefined],
    ['env -- time -p X="1"', undefined],
    ["sudo -n time !", undefined],
    ["time -p env -- time !", undefined],
    ["time --unknown X=1", undefined],
    ["time -o cat X=1", undefined],
  ] as const)("distinguishes reserved time from an opaque command: %j", (value, expected) => {
    expect(inspectBashCommand(`${value} ${operand}`)).toBe(expected);
  });

  test.each([
    ["X='1' cat \"$(which node)\"", refusal],
    ['X="1" cat "$(which node)"', refusal],
    ['cat "$(sudo -n which node)"', refusal],
    ['env -S \'ignored\' "$(cat "$(which node)")"', refusal],
    ['env -u cat "$(which node)"', undefined],
    ['sudo -u cat "$(which node)"', undefined],
    ['exec -a cat "$(which node)"', undefined],
    ['env -u "$(which node)" printf cat', undefined],
    ['sudo -u "$(which node)" printf cat', undefined],
    ['env -u "$(which node)" cat notes.txt', undefined],
    ['sudo -u "$(command -v node)" cat notes.txt', undefined],
    ["env -S 'cat \"$(which node)\"'", undefined],
    ["sudo -s 'cat \"$(which node)\"'", undefined],
    ['command -- -v cat "$(which node)"', undefined],
    ['command -- X=1 cat "$(which node)"', undefined],
    ['env -- if cat "$(which node)"', undefined],
    ['env -- X=1 if cat "$(which node)"', undefined],
  ] as const)(
    "distinguishes option arguments from independent substitutions: %j",
    (value, expected) => {
      expect(inspectBashCommand(value)).toBe(expected);
    },
  );

  test.each(["time -p ! env -i", "time -p X=1 command -- env -i"])(
    "allows the reserved time prefix %j with a plain path or in literal data",
    (prefix) => {
      expect(inspectBashCommand(`${prefix} cat notes.txt`)).toBeUndefined();
      expect(inspectBashCommand(`printf '%s' '${prefix} ${operand}'`)).toBeUndefined();
      expect(inspectBashCommand(`cat <<'EOF'\n${prefix} ${operand}\nEOF`)).toBeUndefined();
    },
  );
});

describe("Inspects shell token boundaries without evaluating commands", () => {
  test.each([
    ["literal backslash in single quotes", String.raw`'\cat' $(which fixture)`, undefined],
    ["variable reference followed by literal words", 'cat "$target which fixture"', undefined],
    [
      "dollar before the closing quote in a delimiter",
      "cat <<'A$'EOF\nA$EOF\ncat $(which fixture)",
      refusal,
    ],
    [
      "literal substitution in a double-quoted delimiter",
      'cat <<"$(which fixture)"\nplain\n$(which fixture)',
      undefined,
    ],
    ["literal backtick in a single-quoted delimiter", "cat <<'`'\nplain\n`", undefined],
    [
      "blank space before quoted delimiter",
      "cat << \t 'DOC'\n$(cat $(which fixture))\nDOC",
      undefined,
    ],
    [
      "a substitution inside an expandable body spanning lines",
      "cat <<DOC\n$(echo\ncat $(which fixture))\nDOC",
      refusal,
    ],
    [
      "an alternate token in an unquoted delimiter",
      "cat <<EO\\x\n$(cat $(which fixture))\nEOx",
      undefined,
    ],
    [
      "compound command with a parenthesized case pattern",
      "case x in (x) cat $(which fixture);; esac",
      refusal,
    ],
    [
      "discovery after a brace-group boundary",
      'cat "$( { true; } )"; cat $(which fixture)',
      refusal,
    ],
    [
      "command name containing a command substitution",
      "ca$(printf extra)t $(which fixture)",
      undefined,
    ],
    [
      "command name containing process-substitution syntax",
      "ca<(printf extra)t $(which fixture)",
      undefined,
    ],
  ] as const)("distinguishes %s", (_description, command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    ["literal backslash in double quotes", String.raw`"\cat" $(which fixture)`, undefined],
    [
      "escaped dollar in double quotes",
      String.raw`cat $(printf "%s" "\$(which fixture)")`,
      undefined,
    ],
    ["apostrophe in double quotes", `cat "' $(which fixture)"`, refusal],
    ["process-substitution text in double quotes", 'cat "<( $(which fixture) )"', refusal],
    ["comment to end of input", ":; #; cat $(which fixture)", undefined],
    ["first command after comment", "# comment\ncat $(which fixture)", refusal],
    ["line continuation before here-string", "cat <<< \\\n $(which fixture)", undefined],
    ["expansion in an output-only redirect", 'cat "$(echo > $(which fixture))"', undefined],
    ["elsewhere, a non-command -v flag", 'cat "$(env -v)"', undefined],
    ["env option on another wrapper", "sudo --unset=fixture cat $(which fixture)", undefined],
    ["option-like operand of a wrapper", "env - cat $(which fixture)", undefined],
    ["unrecognized absolute wrapper", "/usr/bin/env-local cat $(which fixture)", undefined],
    ["unrecognized relative wrapper", "./bin/env cat $(which fixture)", undefined],
    ["not an assignment at the start of a word", ".invalid=1 cat $(which fixture)", undefined],
    ["brace after an ordinary command", "env ! { cat $(which fixture); }", undefined],
    ["non-reserved brace as an argument", "echo { } cat $(which fixture)", undefined],
  ] as const)("distinguishes %s", (_description, command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    "if :; then cat $(which fixture); fi",
    "if false; then :; elif cat $(which fixture); then :; fi",
    "if false; then :; else cat $(which fixture); fi",
    "while cat $(which fixture); do :; done",
    "until cat $(which fixture); do :; done",
    "while :; do cat $(which fixture); done",
    'echo "${ while false; do :; done }"; cat $(which fixture)',
    'echo "${ case x in x) :;; esac }"; cat $(which fixture)',
    "{ :; } >log; cat $(which fixture)",
  ])("checks the executable after compound-command syntax: %j", (command) => {
    expect(inspectBashCommand(command)).toBe(refusal);
  });

  test.each([
    ['echo "$(( (7)))"; cat $(which fixture)', refusal],
    ['echo "$(( (7) + $(cat $(which fixture)) ))"', refusal],
    ['cat "$(( (7) + $(which fixture) ))"', refusal],
    ['echo "$(( (7) + 1 ))"; printf "%s" "$(which fixture)"', undefined],
    ['echo "$(( (7) + 1 ))"; cat notes.txt', undefined],
    [String.raw`echo "$(( (7) + \) ))"; cat $(which fixture)`, refusal],
    ['cat "$(( )$(which fixture) ))"', refusal],
  ] as const)(
    "keeps arithmetic expansion separate from the enclosing command: %j",
    (command, expected) => {
      expect(inspectBashCommand(command)).toBe(expected);
    },
  );

  test.each([
    [
      "quoted delimiter keeps a continued-looking line",
      "cat <<\\EOF\nEOF\\\nEOF\ncat $(which fixture)",
      refusal,
    ],
    [
      "unquoted delimiter can span physical lines",
      "cat <<EOF\nEO\\\nF\ncat $(which fixture)",
      refusal,
    ],
    [
      "a backslash inside the body is not a continuation",
      "cat <<EOF\nEO\\x\n$(cat $(which fixture))\nEOF",
      refusal,
    ],
    [
      "multiple leading tabs on delimiter are removed",
      "cat <<-'EOF'\n\t\tEOF\ncat $(which fixture)",
      refusal,
    ],
    [
      "embedded tab in body is not indentation",
      "cat <<-'EOF'\nE\tOF\ncat $(which fixture)\nEOF",
      undefined,
    ],
    ["backtick in delimiter is not checked as body text", "cat << `which fixture`\nplain", refusal],
    ["unterminated dollar-quoted delimiter is refused", "cat <<$'EOF", refusal],
    [
      "even backslashes do not escape the substitution",
      "cat <<EOF\n\\\\$(cat $(which fixture))\nEOF",
      refusal,
    ],
    [
      "ordinary character after backslash leaves later substitution active",
      "cat <<EOF\n\\x$(cat $(which fixture))\nEOF",
      refusal,
    ],
    [
      "backtick escaped in the body remains literal",
      "cat <<EOF\n\\`cat $(printf fixture)\\`\nEOF",
      undefined,
    ],
  ] as const)("checks here-document boundary: %s", (_description, command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });
});

describe("Inspects closing shell tokens and end of input", () => {
  test.each([
    ["an ordinary here-document delimiter", "cat <<END\nnotes\nEND", undefined],
    [
      "a dollar at the end of a quoted delimiter fragment",
      "cat <<'A$'END\nnotes\nA$END",
      undefined,
    ],
    ["a dollar inside an unquoted delimiter", "cat <<DO$X\nnotes\nDO$X", undefined],
    [
      "nested command text inside a quoted delimiter",
      'cat <<"A$(cat $(which fixture))"\nnotes\nA$(cat $(which fixture))',
      undefined,
    ],
    [
      "continued scan after an unfinished delimiter token",
      "cat <<-<(which fixture)\n\ncat $(which fixture)",
      refusal,
    ],
    [
      "a final expanding here-document line without newline",
      "cat <<END\n$(cat $(which fixture))",
      refusal,
    ],
    [
      "a pair of trailing backslashes before the delimiter",
      "cat <<END\nnotes\\\\\nEND\ncat $(which fixture)",
      refusal,
    ],
    [
      "discovery used in a command name rather than an operand",
      '"$(which fixture)/cat" notes.txt',
      undefined,
    ],
    ["a newline immediately after an empty comment", "#\ncat $(which fixture)", refusal],
    [
      "a final body line independent of quoted text before the document",
      "printf '%s' '$(cat $(which fixture))'; cat <<END\nnotes",
      undefined,
    ],
    ["scoped shell syntax without any discovery", 'cat "$( :; )"', undefined],
    [
      "a subshell ending inside command substitution",
      'echo "$( (true) )"; cat $(which fixture)',
      refusal,
    ],
    [
      "arithmetic ending before a separate command",
      'echo "$(( 1))"; cat $(which fixture)',
      refusal,
    ],
    [
      "arithmetic attached to literal word text",
      'printf "%s" $((1))cat $(which fixture)',
      undefined,
    ],
    [
      "a nested parenthesis before the arithmetic closes",
      'echo "$(( (7) + ( ))"; cat $(which fixture)',
      undefined,
    ],
    [
      "a function substitution inside arithmetic",
      'cat "$(( (7) + ${| which fixture; } ))"',
      refusal,
    ],
    ["closing two brace groups", "{ !; } { cat $(which fixture); }; }", refusal],
    ["a trailing escape in unfinished arithmetic", 'echo "$(( \\', undefined],
    ["a trailing escape in an ordinary word", "echo \\", undefined],
  ] as const)("distinguishes %s", (_description, command, expected) => {
    expect(inspectBashCommand(command)).toBe(expected);
  });

  test.each([
    ["process substitution", "<(printf '%s' ", ")"],
    ["function substitution", "${ printf '%s' ", "; }"],
  ])("shares the nesting limit with %s", (_description, open, close) => {
    const nested = (depth: number) => `echo ${open.repeat(depth)}fixture${close.repeat(depth)}`;
    expect(inspectBashCommand(nested(100))).toBeUndefined();
    expect(inspectBashCommand(nested(101))).toBe(refusal);
  });
});
