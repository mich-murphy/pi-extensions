import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";

const SCRIPT = resolve("scripts/check-test-removals.ts");

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_") && value !== undefined) {
      env[key] = value;
    }
  }
  env.GIT_AUTHOR_NAME = "Test";
  env.GIT_AUTHOR_EMAIL = "test@example.com";
  env.GIT_COMMITTER_NAME = "Test";
  env.GIT_COMMITTER_EMAIL = "test@example.com";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_SYSTEM = "/dev/null";
  return env;
}

type CheckResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

function runScenario(
  baseFiles: Record<string, string>,
  headFiles: Record<string, string | null>,
): CheckResult {
  const dir = mkdtempSync(join(tmpdir(), "check-test-removals-"));
  const env = cleanGitEnv();
  const git = (args: ReadonlyArray<string>) =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" });

  const applyFiles = (files: Record<string, string | null>) => {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      if (content === null) {
        unlinkSync(fullPath);
      } else {
        mkdirSync(dirname(fullPath), { recursive: true });
        writeFileSync(fullPath, content);
      }
    }
  };

  try {
    git(["init", "-b", "main"]);
    applyFiles(baseFiles);
    git(["add", "-A"]);
    git(["commit", "-m", "base"]);

    git(["checkout", "-b", "feature"]);
    applyFiles(headFiles);
    git(["add", "-A"]);
    git(["commit", "--allow-empty", "-m", "head"]);

    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", SCRIPT, "--base", "main", "--head", "HEAD"],
      { cwd: dir, env, encoding: "utf8" },
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void describe("check-test-removals", () => {
  void it("does not run the CLI when imported as a module", async () => {
    const module = await import("../scripts/check-test-removals.ts");
    assert.equal(typeof module, "object");
  });

  void it("passes when tests are only added or edited without removing titles", () => {
    const result = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": [
          'import { describe, expect, test } from "vitest";',
          'describe("demo", () => {',
          '  test("keeps behaviour", () => {',
          "    expect(/ok/u.test('ok')).toBe(true);",
          "  });",
          "});",
        ].join("\n"),
      },
      {
        "packages/pi-demo/test/unit.test.ts": [
          'import { describe, expect, test } from "vitest";',
          'describe("demo", () => {',
          '  test("keeps behaviour", () => {',
          "    expect(1 + 1).toBe(2);",
          "  });",
          '  test("adds coverage", () => {',
          "    expect(true).toBe(true);",
          "  });",
          "});",
        ].join("\n"),
      },
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  void it("detects removed Vitest/Jest declarations including next-line titles, each, prop, and deleted files", () => {
    const result = runScenario(
      {
        "packages/pi-demo/test/variants.test.ts": [
          'test("plain test", () => {});',
          'it("it test", () => {});',
          "test(",
          '  "next line title",',
          "  () => {},",
          ");",
          "test.each<[string, number]>([",
          '  ["a", 1],',
          "])(",
          '  "each title %s",',
          "  () => {},",
          ");",
          'it.each([1, 2])("it each %d", () => {});',
          "test.each([['table fallback title', 1]])(dynamicTitle, () => {});",
          "test(`leaves the text alone for a $name space`, () => {});",
          "test(`handles ${kind} case`, () => {});",
          'test.prop([arb])("prop title", () => {});',
          'test.prop("direct prop title", [arb], () => {});',
          'test.skipIf(false).each([1])("chained each %d", () => {});',
          'test.todo("todo title");',
          "test(",
          "  String.raw`raw \\n title`,",
          "  () => {},",
          ");",
          'test("stays", () => {});',
        ].join("\n"),
        "packages/pi-demo/test/deleted.test.ts": 'it.effect("deleted file test", () => {});\n',
      },
      {
        "packages/pi-demo/test/variants.test.ts": 'test("stays", () => {});\n',
        "packages/pi-demo/test/deleted.test.ts": null,
      },
    );

    assert.equal(result.status, 1);
    for (const expected of [
      'packages/pi-demo/test/variants.test.ts: "plain test"',
      'packages/pi-demo/test/variants.test.ts: "it test"',
      'packages/pi-demo/test/variants.test.ts: "next line title"',
      'packages/pi-demo/test/variants.test.ts: "each title %s"',
      'packages/pi-demo/test/variants.test.ts: "it each %d"',
      'packages/pi-demo/test/variants.test.ts: "table fallback title"',
      'packages/pi-demo/test/variants.test.ts: "leaves the text alone for a $name space"',
      'packages/pi-demo/test/variants.test.ts: "handles ${kind} case"',
      'packages/pi-demo/test/variants.test.ts: "prop title"',
      'packages/pi-demo/test/variants.test.ts: "direct prop title"',
      'packages/pi-demo/test/variants.test.ts: "chained each %d"',
      'packages/pi-demo/test/variants.test.ts: "todo title"',
      String.raw`packages/pi-demo/test/variants.test.ts: "raw \\n title"`,
      'packages/pi-demo/test/deleted.test.ts: "deleted file test"',
    ]) {
      assert.ok(
        result.stderr.includes(expected),
        `expected stderr to include ${expected}\n${result.stderr}`,
      );
    }
    assert.match(result.stderr, /test-removal-proof\/<name>\.json/u);
    assert.match(result.stderr, /CONTRIBUTING\.md/u);
    assert.match(result.stderr, /Remove a test that adds no detection/u);
  });

  void it("counts repeated titles and treats a renamed test as removed plus added", () => {
    const repeated = runScenario(
      {
        "packages/pi-demo/test/dup.test.ts": [
          'test("same title", () => {});',
          'test("same title", () => {});',
        ].join("\n"),
      },
      {
        "packages/pi-demo/test/dup.test.ts": 'test("same title", () => {});\n',
      },
    );
    assert.equal(repeated.status, 1);
    assert.ok(repeated.stderr.includes('packages/pi-demo/test/dup.test.ts: "same title"'));

    const renamed = runScenario(
      {
        "packages/pi-demo/test/rename.test.ts": 'test("old title", () => {});\n',
      },
      {
        "packages/pi-demo/test/rename.test.ts": 'test("new title", () => {});\n',
      },
    );
    assert.equal(renamed.status, 1);
    assert.ok(renamed.stderr.includes('packages/pi-demo/test/rename.test.ts: "old title"'));
  });

  void it("ignores regex.test calls, comments, and string literals", () => {
    const result = runScenario(
      {
        "packages/pi-demo/test/ignore.test.ts": [
          '// test("commented out", () => {});',
          String.raw`const sample = "test(\"in string\", () => {})";`,
          'test("real test", () => {',
          '  const ok = /abc/u.test("abc");',
          "  void sample;",
          "  void ok;",
          "});",
        ].join("\n"),
      },
      {
        "packages/pi-demo/test/ignore.test.ts": 'test("real test", () => {});\n',
      },
    );

    assert.equal(result.status, 0);
  });

  void it("detects removed Rust test functions and ignores cfg(test) modules and comments", () => {
    const result = runScenario(
      {
        "packages/pi-peers/gateway/tests/sample.rs": [
          "#[cfg(test)]",
          "mod helpers {",
          "    // #[test] fn commented_out() {}",
          '    const S: &str = r#"#[test] fn in_raw_string() {}"#;',
          "}",
          "#[test]",
          "fn plain_rust_test() {}",
          "#[tokio::test(start_paused = true)]",
          "async fn async_rust_test() {}",
          "#[hegel::test(settings(100, 1))]",
          "#[ignore]",
          "pub fn prop_rust_test() {}",
          "#[test]",
          "fn stays() {}",
        ].join("\n"),
      },
      {
        "packages/pi-peers/gateway/tests/sample.rs": "#[test]\nfn stays() {}\n",
      },
    );

    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes('packages/pi-peers/gateway/tests/sample.rs: "plain_rust_test"'),
    );
    assert.ok(
      result.stderr.includes('packages/pi-peers/gateway/tests/sample.rs: "async_rust_test"'),
    );
    assert.ok(
      result.stderr.includes('packages/pi-peers/gateway/tests/sample.rs: "prop_rust_test"'),
    );
    assert.ok(!result.stderr.includes("commented_out"));
    assert.ok(!result.stderr.includes("in_raw_string"));
  });

  void it("passes when a tracked proof file added in the PR covers all removed tests", () => {
    const result = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": [
          'test("covered by mutation", () => {});',
          'test("covered by planted fault", () => {});',
        ].join("\n"),
      },
      {
        "packages/pi-demo/test/unit.test.ts": 'test("stays", () => {});\n',
        "test-removal-proof/demo.json": JSON.stringify(
          {
            removedTests: [
              {
                file: "packages/pi-demo/test/unit.test.ts",
                title: "covered by mutation",
                mutationCompare: {
                  command:
                    "npm run mutation -- packages/pi-demo --kill-matrix --format json --quiet --compare /reports/pi-demo.json",
                  lostMutants: 0,
                },
              },
              {
                file: "packages/pi-demo/test/unit.test.ts",
                title: "covered by planted fault",
                plantedFaults: [
                  {
                    fault: "return empty string from formatter",
                    caughtBy: "packages/pi-demo/test/unit.test.ts: stays",
                  },
                ],
              },
            ],
          },
          null,
          2,
        ),
      },
    );

    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
  });

  void it("rejects unchanged old proof files and malformed or incomplete proof files", () => {
    const staleProof = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": 'test("stale target", () => {});\n',
        "test-removal-proof/old.json": JSON.stringify({
          removedTests: [
            {
              file: "packages/pi-demo/test/unit.test.ts",
              title: "stale target",
              mutationCompare: {
                command: "npm run mutation -- --compare old.json",
                lostMutants: 0,
              },
            },
          ],
        }),
      },
      {
        "packages/pi-demo/test/unit.test.ts": "",
      },
    );
    assert.equal(staleProof.status, 1);
    assert.ok(staleProof.stderr.includes('packages/pi-demo/test/unit.test.ts: "stale target"'));

    const lostMutant = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": 'test("lost one", () => {});\n',
      },
      {
        "packages/pi-demo/test/unit.test.ts": "",
        "test-removal-proof/bad.json": JSON.stringify({
          removedTests: [
            {
              file: "packages/pi-demo/test/unit.test.ts",
              title: "lost one",
              mutationCompare: { command: "npm run mutation -- --compare a.json", lostMutants: 1 },
            },
          ],
        }),
      },
    );
    assert.equal(lostMutant.status, 1);
    assert.match(lostMutant.stderr, /test-removal-proof\/bad\.json/u);
    assert.match(lostMutant.stderr, /"lostMutants": 0/u);

    const missingEvidence = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": 'test("no evidence", () => {});\n',
      },
      {
        "packages/pi-demo/test/unit.test.ts": "",
        "test-removal-proof/empty.json": JSON.stringify({
          removedTests: [
            {
              file: "packages/pi-demo/test/unit.test.ts",
              title: "no evidence",
            },
          ],
        }),
      },
    );
    assert.equal(missingEvidence.status, 1);
    assert.match(missingEvidence.stderr, /must include "mutationCompare"/u);

    const invalidJson = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": 'test("bad json", () => {});\n',
      },
      {
        "packages/pi-demo/test/unit.test.ts": "",
        "test-removal-proof/broken.json": "{not valid json",
      },
    );
    assert.equal(invalidJson.status, 1);
    assert.match(invalidJson.stderr, /test-removal-proof\/broken\.json/u);

    const emptyFaults = runScenario(
      {
        "packages/pi-demo/test/unit.test.ts": 'test("empty faults", () => {});\n',
      },
      {
        "packages/pi-demo/test/unit.test.ts": "",
        "test-removal-proof/empty-faults.json": JSON.stringify({
          removedTests: [
            {
              file: "packages/pi-demo/test/unit.test.ts",
              title: "empty faults",
              plantedFaults: [],
            },
          ],
        }),
      },
    );
    assert.equal(emptyFaults.status, 1);
    assert.match(emptyFaults.stderr, /test-removal-proof\/empty-faults\.json/u);
    assert.match(emptyFaults.stderr, /plantedFaults/u);
  });

  void it("compares against the merge base when the base branch advances", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-test-removals-mergebase-"));
    const env = cleanGitEnv();
    const git = (args: ReadonlyArray<string>) =>
      execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" });
    const write = (relPath: string, content: string) => {
      const fullPath = join(dir, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    };

    try {
      git(["init", "-b", "main"]);
      write("packages/pi-demo/test/unit.test.ts", 'test("base test", () => {});\n');
      git(["add", "-A"]);
      git(["commit", "-m", "base"]);

      git(["checkout", "-b", "feature"]);
      write(
        "packages/pi-demo/test/unit.test.ts",
        'test("base test", () => {});\ntest("feature test", () => {});\n',
      );
      git(["add", "-A"]);
      git(["commit", "-m", "feature"]);

      git(["checkout", "main"]);
      write(
        "packages/pi-demo/test/unit.test.ts",
        'test("base test", () => {});\ntest("main added later", () => {});\n',
      );
      git(["add", "-A"]);
      git(["commit", "-m", "main advances"]);

      git(["checkout", "feature"]);
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", SCRIPT, "--base", "main", "--head", "HEAD"],
        { cwd: dir, env, encoding: "utf8" },
      );
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
