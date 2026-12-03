import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { CHECKS_MESSAGE_TYPE, MAX_OUTPUT_CHARS } from "../checks";
import { fakePi } from "./fake-pi";
import type { Exec } from "./fake-pi";

const HOOKS = `repos:
  - repo: builtin
    hooks:
      - id: trailing-whitespace
      - id: check-yaml
`;

let root: string;
let outside: string;

function git(...args: Array<string>): void {
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: root,
    },
  );
}

function content(result: Awaited<ReturnType<ReturnType<typeof fakePi>["settle"]>>): string {
  const entry = result?.entries?.at(-1);

  return entry?.type === "custom_message" && typeof entry.content === "string" ? entry.content : "";
}

const result = (overrides: Partial<ExecResult>): ExecResult => ({
  stdout: "",
  stderr: "",
  code: 0,
  killed: false,
  truncated: false,
  ...overrides,
});

const never: Exec = async () => {
  throw new Error("exec must not run");
};

function scripted(...prek: Array<ExecResult>): Exec {
  return async (command) => {
    if (command === "git") {
      return result({ stdout: `${root}\n` });
    }

    const next = prek.shift();

    if (next === undefined) {
      throw new Error("unexpected prek run");
    }

    return next;
  };
}

describe("pi-checks", () => {
  beforeEach(() => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-checks-")));
    root = join(base, "repo");
    outside = join(base, "outside");
    mkdirSync(join(root, "sub"), { recursive: true });
    mkdirSync(outside);
    git("init", "-q");
    writeFileSync(join(root, ".pre-commit-config.yaml"), HOOKS);
    git("add", "-A");
    git("commit", "-qm", "init");
  });

  afterEach(() => {
    rmSync(join(root, ".."), { recursive: true, force: true });
  });

  describe("pi-checks with real prek", () => {
    test("does nothing when no file was edited", async () => {
      const pi = fakePi({ cwd: root });

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls).toHaveLength(0);
    });

    test("passes silently when the edited files are clean", async () => {
      writeFileSync(join(root, "ok.yaml"), "a: 1\n");
      const pi = fakePi({ cwd: root });
      pi.tool("write", "ok.yaml");

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls.map((call) => call.command)).toStrictEqual(["git", "prek"]);
      expect(pi.calls[1]?.args).toStrictEqual([
        "run",
        "-q",
        "--color",
        "never",
        "--stage",
        "pre-commit",
        "--files",
        "ok.yaml",
      ]);
    });

    test("reports fixes in place without asking for a continuation", async () => {
      writeFileSync(join(root, "sub", "t.txt"), "x  \n");
      const pi = fakePi({ cwd: join(root, "sub") });
      pi.tool("edit", "t.txt");

      const settled = await pi.settle();

      expect(settled?.continue).toBeUndefined();
      expect(content(settled)).toBe(
        "prek hooks fixed these files in place: sub/t.txt. Read a file again before editing it.",
      );
      expect(settled?.entries?.at(-1)).toMatchObject({
        customType: CHECKS_MESSAGE_TYPE,
        display: true,
      });
      expect(readFileSync(join(root, "sub", "t.txt"), "utf8")).toBe("x\n");
    });

    test("sends failures back and continues once per user prompt", async () => {
      writeFileSync(join(root, "bad.yaml"), "a: [\n");
      const pi = fakePi({ cwd: root });

      pi.input("interactive");
      pi.tool("write", join(root, "bad.yaml"));
      const first = await pi.settle();
      expect(first?.continue).toBe(true);
      expect(content(first)).toContain("prek pre-commit hooks failed on files you changed:");
      expect(content(first)).toContain("bad.yaml: Failed to yaml decode");
      expect(pi.calls.filter((call) => call.command === "prek")).toHaveLength(2);

      pi.input("extension");
      pi.tool("edit", "bad.yaml");
      const second = await pi.settle();
      expect(second?.continue).toBeUndefined();
      expect(content(second)).toContain("bad.yaml: Failed to yaml decode");

      pi.input("rpc");
      pi.tool("edit", "bad.yaml");
      await expect(pi.settle()).resolves.toMatchObject({ continue: true });
    });

    test("checks each edited file once per settle", async () => {
      writeFileSync(join(root, "ok.yaml"), "a: 1\n");
      const pi = fakePi({ cwd: root });
      pi.tool("edit", "ok.yaml");
      pi.tool("write", "./ok.yaml");

      await pi.settle();
      expect(pi.calls[1]?.args.slice(-2)).toStrictEqual(["--files", "ok.yaml"]);

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls).toHaveLength(2);
    });

    test("reports a broken configuration without continuing", async () => {
      writeFileSync(join(root, ".pre-commit-config.yaml"), "repos: [\n");
      writeFileSync(join(root, "t.txt"), "x\n");
      const pi = fakePi({ cwd: root });
      pi.tool("write", "t.txt");

      const settled = await pi.settle();
      expect(settled?.continue).toBeUndefined();
      expect(content(settled)).toBe(
        "prek could not run the hooks: error: Failed to parse `.pre-commit-config.yaml`",
      );
    });

    test("skips repositories without a prek configuration", async () => {
      rmSync(join(root, ".pre-commit-config.yaml"));
      writeFileSync(join(root, "t.txt"), "x  \n");
      const pi = fakePi({ cwd: root });
      pi.tool("write", "t.txt");

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls.map((call) => call.command)).toStrictEqual(["git"]);
    });

    test("skips directories outside a git repository", async () => {
      writeFileSync(join(outside, "t.txt"), "x  \n");
      const pi = fakePi({ cwd: outside });
      pi.tool("write", "t.txt");

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls.map((call) => call.command)).toStrictEqual(["git"]);
    });

    test("checks only files inside the repository", async () => {
      writeFileSync(join(outside, "t.txt"), "x  \n");
      const pi = fakePi({ cwd: root });
      pi.tool("write", join(outside, "t.txt"));

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls.map((call) => call.command)).toStrictEqual(["git"]);
      expect(readFileSync(join(outside, "t.txt"), "utf8")).toBe("x  \n");
    });
  });

  describe("pi-checks gating", () => {
    test.each([
      ["read", "t.txt", false],
      ["bash", "t.txt", false],
      ["edit", "t.txt", true],
      ["write", 42, false],
      ["edit", undefined, false],
    ])("ignores %s with path %s and error %s", async (tool, path, isError) => {
      const pi = fakePi({ cwd: root, exec: never });
      pi.tool(tool, path, isError);

      await expect(pi.settle()).resolves.toBeUndefined();
    });

    test.each(["aborted", "error"] as const)("does not run after an %s run", async (outcome) => {
      const pi = fakePi({ cwd: root, exec: never });
      pi.tool("edit", "t.txt");

      await expect(pi.settle(outcome)).resolves.toBeUndefined();
      await expect(pi.settle()).resolves.toBeUndefined();
    });

    test("does not run hooks in an untrusted project", async () => {
      const pi = fakePi({ cwd: root, exec: never, trusted: false });
      pi.tool("edit", "t.txt");

      await expect(pi.settle()).resolves.toBeUndefined();
    });

    test("forgets edits when a session starts", async () => {
      const pi = fakePi({ cwd: root, exec: never });
      pi.tool("edit", "t.txt");
      pi.sessionStart();

      await expect(pi.settle()).resolves.toBeUndefined();
    });

    test("/checks turns checks off and on for the session", async () => {
      writeFileSync(join(root, "t.txt"), "x  \n");
      const pi = fakePi({ cwd: root });

      pi.tool("edit", "t.txt");
      await pi.command("off");
      pi.tool("edit", "t.txt");
      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls).toHaveLength(0);

      await pi.command("");
      await pi.command("maybe");
      pi.tool("edit", "t.txt");
      expect(content(await pi.settle())).toContain("fixed these files in place");
      expect(pi.notifications).toStrictEqual([
        "Checks is off for this session.",
        "Checks is on for this session.",
        "Usage: /checks [on|off]",
      ]);
    });
  });

  describe("pi-checks with a scripted prek", () => {
    test("reports a prek run that timed out", async () => {
      const pi = fakePi({ cwd: root, exec: scripted(result({ code: 143, killed: true })) });
      pi.tool("edit", "t.txt");

      const settled = await pi.settle();
      expect(settled?.continue).toBeUndefined();
      expect(content(settled)).toBe("prek stopped after 120 s without a result.");
    });

    test("reports a second run that timed out", async () => {
      const pi = fakePi({
        cwd: root,
        exec: scripted(result({ code: 1, stdout: "Failed" }), result({ code: 143, killed: true })),
      });
      pi.tool("edit", "t.txt");

      expect(content(await pi.settle())).toBe("prek stopped after 120 s without a result.");
    });

    test("stays quiet when the user aborts the run", async () => {
      const controller = new AbortController();
      controller.abort();
      const pi = fakePi({ cwd: root, exec: scripted(result({ code: 143, killed: true })) });
      pi.setSignal(controller.signal);
      pi.tool("edit", "t.txt");

      await expect(pi.settle()).resolves.toBeUndefined();
      expect(pi.calls[0]?.options.signal).toBe(controller.signal);
    });

    test("reports prek missing from PATH", async () => {
      const pi = fakePi({
        cwd: root,
        exec: scripted(result({ code: 1, stderr: "spawn prek ENOENT" })),
      });
      pi.tool("edit", "t.txt");

      expect(content(await pi.settle())).toBe("prek could not run the hooks: spawn prek ENOENT");
    });

    test("truncates long failure output", async () => {
      const long = "x".repeat(MAX_OUTPUT_CHARS + 10);
      const pi = fakePi({
        cwd: root,
        exec: scripted(result({ code: 1, stdout: long }), result({ code: 1, stdout: long })),
      });
      pi.tool("edit", "t.txt");

      const text = content(await pi.settle());
      expect(text).toContain(`${"x".repeat(MAX_OUTPUT_CHARS)}\n… (output truncated)`);
      expect(text).not.toContain("x".repeat(MAX_OUTPUT_CHARS + 1));
    });
  });
});
