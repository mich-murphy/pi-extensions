import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkFileComments } from "../scripts/no-comments-files.ts";

void describe("non-TS comment checks", () => {
  void describe("Rust (.rs)", () => {
    void it("allows doc comments, bare URLs, license headers, SAFETY comments, and strings with //", () => {
      const code = [
        "//! Module contract.",
        "// SPDX-License-Identifier: MIT",
        "// https://github.com/rust-lang/rust/issues/12345",
        "/// Public API contract.",
        "pub fn demo() -> &'static str {",
        '    let url = "https://example.com//not-a-comment";',
        '    let raw = r#"// also not a comment"#;',
        "    let slash = '/';",
        "    // SAFETY: pointer is aligned and valid for the lifetime of demo",
        "    let _ = (url, raw, slash);",
        '    "ok"',
        "}",
      ].join("\n");

      assert.deepEqual(checkFileComments("src/lib.rs", code), []);
    });

    void it("rejects plain line comments, block comments, //// comments, and TODO without link", () => {
      const code = [
        "// plain comment",
        "//// four slashes are not a doc comment",
        "/* block comment */",
        "// TODO: fix later",
        "/// FIXME: broken doc TODO without link",
        "let x = 1; // inline comment",
      ].join("\n");

      const problems = checkFileComments("src/lib.rs", code);
      assert.equal(problems.length, 6);
      assert.match(problems[0] ?? "", /^src\/lib\.rs:1: Plain Rust comments are banned/u);
      assert.match(problems[1] ?? "", /^src\/lib\.rs:2: Plain Rust comments are banned/u);
      assert.match(problems[2] ?? "", /^src\/lib\.rs:3: Plain Rust comments are banned/u);
      assert.match(
        problems[3] ?? "",
        /^src\/lib\.rs:4: TODO\/FIXME\/XXX comments without an issue URL are banned/u,
      );
      assert.match(
        problems[4] ?? "",
        /^src\/lib\.rs:5: TODO\/FIXME\/XXX comments without an issue URL are banned/u,
      );
      assert.match(problems[5] ?? "", /^src\/lib\.rs:6: Plain Rust comments are banned/u);
    });
  });

  void describe("Shell, TOML, Nix, Dockerfile, INI", () => {
    void it("allows shebangs, bare URLs, license headers, and explained shellcheck directives", () => {
      const shell = [
        "#!/usr/bin/env bash",
        "# SPDX-License-Identifier: MIT",
        "# https://github.com/koalaman/shellcheck/wiki/SC2086",
        "# shellcheck disable=SC2086 -- intentional word splitting of CLI flags",
        "# shellcheck shell=bash",
        'while (($# > 0)); do echo "${1#--flag=}"; shift; done',
      ].join("\n");

      assert.deepEqual(checkFileComments("scripts/run.sh", shell), []);
    });

    void it("rejects prose comments, unscoped or unexplained shellcheck disables, and TODO without link", () => {
      const shell = [
        "#!/usr/bin/env bash",
        "# narrates the script",
        "# shellcheck disable=SC2086",
        "# shellcheck disable=all -- too broad",
        "# TODO: clean this up",
      ].join("\n");

      const problems = checkFileComments("scripts/run.sh", shell);
      assert.equal(problems.length, 4);
      assert.match(problems[0] ?? "", /^scripts\/run\.sh:2: Comments are banned/u);
      assert.match(problems[1] ?? "", /^scripts\/run\.sh:3: Suppressions need a reason/u);
      assert.match(
        problems[2] ?? "",
        /^scripts\/run\.sh:4: Suppressions must name a specific rule/u,
      );
      assert.match(
        problems[3] ?? "",
        /^scripts\/run\.sh:5: TODO\/FIXME\/XXX comments without an issue URL are banned/u,
      );

      assert.equal(checkFileComments("Cargo.toml", "# comment\nname = 'x'\n").length, 1);
      assert.equal(checkFileComments("flake.nix", "{ # comment\n}\n").length, 1);
      assert.equal(
        checkFileComments("config/app.Dockerfile", "# comment\nFROM scratch\n").length,
        1,
      );
    });
  });

  void describe("YAML (.yml / .yaml)", () => {
    void it("allows SHA-pin version tags, renovate directives, and # inside quoted strings", () => {
      const yaml = [
        "steps:",
        "  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
        "  - name: Run this run's check",
        '    run: echo "### Heading"',
        "env:",
        "  # renovate: datasource=npm depName=renovate",
        "  RENOVATE_VERSION: 45.23.2",
      ].join("\n");

      assert.deepEqual(checkFileComments(".github/workflows/ci.yml", yaml), []);
    });

    void it("rejects prose comments and non-SHA-pin trailing comments", () => {
      const yaml = [
        "# banner",
        "steps:",
        "  - uses: actions/checkout@v7 # floating tag comment",
      ].join("\n");

      const problems = checkFileComments(".github/workflows/ci.yml", yaml);
      assert.equal(problems.length, 2);
      assert.match(problems[0] ?? "", /^\.github\/workflows\/ci\.yml:1: Comments are banned/u);
      assert.match(problems[1] ?? "", /^\.github\/workflows\/ci\.yml:3: Comments are banned/u);
    });
  });

  void describe("Python (.py)", () => {
    void it("allows shebangs, strings with #, and scoped explained noqa/type: ignore", () => {
      const py = [
        "#!/usr/bin/env python3",
        'fmt = "#{pane_pid}"',
        '"""',
        "# inside docstring",
        '"""',
        "x = 1  # noqa: E501 -- long fixture line",
        "y = 2  # type: ignore[arg-type] -- dynamic test stub",
      ].join("\n");

      assert.deepEqual(checkFileComments("scripts/tool.py", py), []);
    });

    void it("rejects prose comments and unscoped or unexplained noqa/type: ignore", () => {
      const py = [
        "# comment",
        "x = 1  # noqa",
        "y = 2  # noqa: E501",
        "z = 3  # type: ignore",
        "w = 4  # type: ignore[assignment]",
      ].join("\n");

      const problems = checkFileComments("scripts/tool.py", py);
      assert.equal(problems.length, 5);
      assert.match(problems[0] ?? "", /^scripts\/tool\.py:1: Comments are banned/u);
      assert.match(
        problems[1] ?? "",
        /^scripts\/tool\.py:2: Suppressions must name a specific rule/u,
      );
      assert.match(problems[2] ?? "", /^scripts\/tool\.py:3: Suppressions need a reason/u);
      assert.match(
        problems[3] ?? "",
        /^scripts\/tool\.py:4: Suppressions must name a specific rule/u,
      );
      assert.match(problems[4] ?? "", /^scripts\/tool\.py:5: Suppressions need a reason/u);
    });
  });

  void describe("JSON / JSONC", () => {
    void it("allows URLs in strings, bare URL comments, and ignores package-lock.json", () => {
      const jsonc = [
        "// https://docs.fallow.tools",
        "{",
        '  "url": "https://example.com//path"',
        "}",
      ].join("\n");

      assert.deepEqual(checkFileComments("config/app.jsonc", jsonc), []);
      assert.deepEqual(checkFileComments("package-lock.json", "// ignored\n{}"), []);
    });

    void it("rejects line and block prose comments in JSON and JSONC", () => {
      const jsonc = ["// prose comment", "/* block comment */", "{}"].join("\n");
      const problems = checkFileComments("config/app.jsonc", jsonc);
      assert.equal(problems.length, 2);
      assert.match(problems[0] ?? "", /^config\/app\.jsonc:1: Comments are banned in JSON\/JSONC/u);
      assert.match(problems[1] ?? "", /^config\/app\.jsonc:2: Comments are banned in JSON\/JSONC/u);
    });
  });
});
