import { integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import {
  analyzeBashInvocation,
  rewriteBashResultText,
  stripAnsi,
  truncateText,
} from "../rewriter-helpers.ts";
import { bashExchange } from "./router-fixture.ts";

function shellWords(raw: string) {
  const single = `'${raw.replaceAll("'", String.raw`'\''`)}'`;
  const double = `"${raw.replaceAll(/["\\$`]/gu, String.raw`\$&`)}"`;
  return [single, double, `''${double}\\|`];
}

describe("rewrite helpers", () => {
  test("keeps quoted operators literal and separates redirected pipelines", () => {
    expect(
      analyzeBashInvocation(
        `FOO=bar git -C 'a b' diff 2>/dev/null |\n head && rg "a|b"; cat x\\ y || echo ok\nls`,
      ),
    ).toStrictEqual({
      pipelines: [
        [["git", "-C", "a b", "diff"], ["head"]],
        [["rg", "a|b"]],
        [["cat", "x y"]],
        [["echo", "ok"]],
        [["ls"]],
      ],
      noProcess: false,
      unsafePipelines: [3],
    });
  });

  test(
    "round-trips literal shell words across separators and redirects",
    () => {
      assertHegel(propertySettings(), (tc) => {
        const raw = tc.draw(text());
        const separator = tc.draw(sampledFrom([" && ", " || ", "; ", "\n"]));
        for (const [index, quoted] of shellWords(raw).entries()) {
          const expected = [raw, raw, `${raw}|`][index];
          expect(
            analyzeBashInvocation(`echo ${quoted}<input 2>&1${separator}git diff | cat`),
          ).toMatchObject({
            pipelines: [[["echo", expected]], [["git", "diff"], ["cat"]]],
          });
        }
      });
    },
    propertyTimeout(5000),
  );

  test(
    "rejects unsupported syntax even next to a recognized invocation",
    () => {
      assertHegel(propertySettings(), (tc) => {
        const count = tc.draw(integers({ minValue: 1, maxValue: 5000 }));
        const bad = tc.draw(
          sampledFrom([
            "$(echo x)",
            "`x`",
            "(cat x)",
            "cat <<EOF",
            "cat &",
            "f() { true; }",
            "if true; then true; fi",
            "'unterminated",
            "cat >",
            "cat |",
          ]),
        );
        const command = `git diff | head -n ${count}`;
        const forms = [`${command}; ${bad}`, `${bad}; ${command}`, `${command} | ${bad}`];
        expect(analyzeBashInvocation(tc.draw(sampledFrom(forms)))).toBeUndefined();
        const literal = shellWords(bad)[0];
        expect(
          analyzeBashInvocation(`${command}; echo ${literal}`)?.pipelines.at(-1),
        ).toStrictEqual([["echo", bad]]);
      });
    },
    propertyTimeout(5000),
  );

  test.each([
    ["export RADIUS_NO_PROCESS=yes; git status", true],
    ["RADIUS_NO_PROCESS=1 git diff", true],
    ["RADIUS_NO_PROCESS='' git diff", false],
    ["RADIUS_NO_PROCESS=0 git diff", false],
    ["echo RADIUS_NO_PROCESS=1; git diff", false],
    ["RADIUS_NO_PROCESS+=yes git diff", true],
    ["readonly RADIUS_NO_PROCESS+=yes; git diff", true],
    ["local RADIUS_NO_PROCESS=yes; git diff", true],
    ["typeset RADIUS_NO_PROCESS=yes; git diff", true],
    ["env -u OTHER -- RADIUS_NO_PROCESS=yes git diff", true],
    ["env echo RADIUS_NO_PROCESS=1; git diff", false],
    ["builtin export RADIUS_NO_PROCESS=1; git status", true],
    ["command export RADIUS_NO_PROCESS=yes; git status", true],
  ] as const)("reads the opt-out in %s", (command, expected) => {
    expect(analyzeBashInvocation(command)?.noProcess).toBe(expected);
  });

  test("keeps quoted numeric words next to a redirect (review 10 control)", () => {
    expect(analyzeBashInvocation("grep -Hn -e '2'<input -o")?.pipelines).toStrictEqual([
      [["grep", "-Hn", "-e", "2", "-o"]],
    ]);
  });

  test("rewrites a single successful bash result only when it shrinks", () => {
    const { result } = bashExchange("git diff", "original result");
    expect(
      rewriteBashResultText(result, "git diff", ({ text: original }) => original.slice(0, 8)),
    ).toStrictEqual({
      ...result,
      content: [{ type: "text", text: "original" }],
    });
    expect(rewriteBashResultText(result, "git diff", ({ text: original }) => `${original}!`)).toBe(
      result,
    );
    expect(rewriteBashResultText(result, "RADIUS_NO_PROCESS=1 git diff", () => "short")).toBe(
      result,
    );
  });

  test("strips ANSI color and hyperlinks without touching content", () => {
    expect(
      stripAnsi(
        "\u001b[31mred\u001b[0m \u001b]8;;https://example.test\u0007link\u001b]8;;\u001b\\",
      ),
    ).toBe("red link");
  });

  test("truncates before a split surrogate pair", () => {
    expect(truncateText("a🦊bc", 3)).toBe("a…");
    expect(truncateText("a🦊", 3)).toBe("a🦊");
  });
});
