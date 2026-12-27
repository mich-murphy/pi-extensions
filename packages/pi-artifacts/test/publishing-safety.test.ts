import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { place, readDestinations } from "../destinations.ts";
import { findSecrets } from "../scan.ts";
import { takeSnapshot } from "../snapshot.ts";
import type { Exec } from "../snapshot.ts";
import { git, runCommand } from "./run-command.ts";

const ACME = { name: "Acme", url: "https://artifacts.acme.example", roots: ["~/acme"] };
const GLOBEX = { name: "Globex", url: "https://artifacts.globex.example", roots: ["~/globex"] };

let home = "";

function write(files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content);
  }
}

async function destinationOf(path: string, destinations = [ACME, GLOBEX]): Promise<string> {
  const { destination } = await place(join(home, path), destinations, home);

  return destination.name;
}

async function snapshot(path: string) {
  const named = join(home, path);

  return takeSnapshot(named, await place(named, [ACME, GLOBEX], home), runCommand);
}

function reporting(code: number, reportFor: (scanned: string) => string): Exec {
  return async (_command, args) => {
    const path = args.find((arg) => arg.startsWith("--report-path="))?.slice(14);

    if (path !== undefined) {
      writeFileSync(path, reportFor(args[1] ?? ""));
    }

    return {
      stdout: "",
      stderr: "",
      code: path === undefined ? 0 : code,
      killed: false,
      truncated: false,
    };
  };
}

const findingTokens = reporting(3, (scanned) =>
  JSON.stringify(
    readdirSync(scanned, { recursive: true, encoding: "utf8" })
      .filter((path) => /\.(?:txt|md)$/u.test(path))
      .map((path) => join(scanned, path))
      .filter((path) => readFileSync(path, "utf8").includes("TOKEN"))
      .map((path) => ({ RuleID: "token", File: path, StartLine: 1, Secret: "TOKEN" })),
  ),
);

describe("publishing safely", () => {
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-safety-")));
    write({ "acme/plan.md": "# Plan", "globex/plan.md": "# Plan", "other/plan.md": "# Plan" });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  describe("choosing a destination", () => {
    test("goes by the folder that holds the file", async () => {
      await expect(destinationOf("acme/plan.md")).resolves.toBe("Acme");
      await expect(destinationOf("globex/plan.md")).resolves.toBe("Globex");
    });

    test("refuses a file outside every destination", async () => {
      await expect(destinationOf("other/plan.md")).rejects.toThrow("isn't in a folder");
      write({ "acme-old/plan.md": "x" });
      await expect(destinationOf("acme-old/plan.md")).rejects.toThrow("isn't in a folder");
    });

    test("goes by where a linked folder really is", async () => {
      symlinkSync(join(home, "globex"), join(home, "acme/shared"));

      await expect(destinationOf("acme/shared/plan.md")).resolves.toBe("Globex");
    });

    test("refuses a file that two destinations claim", async () => {
      const nested = { ...GLOBEX, roots: ["~/acme/client"] };
      write({ "acme/client/plan.md": "x" });

      await expect(destinationOf("acme/client/plan.md", [ACME, nested])).rejects.toThrow(
        "belongs to both Acme and Globex",
      );
    });

    test("treats a worktree as part of its main repository", async () => {
      write({ "acme/app/index.md": "x" });
      await git(join(home, "acme/app"), "init", "--quiet");
      await git(join(home, "acme/app"), "add", ".");
      await git(join(home, "acme/app"), "commit", "--quiet", "--message", "x");
      await git(join(home, "acme/app"), "worktree", "add", "--quiet", join(home, ".trees/one"));

      await expect(destinationOf(".trees/one/index.md")).resolves.toBe("Acme");
      const { files } = await snapshot(".trees/one");
      expect(files.map(({ path }) => path)).toStrictEqual(["index.md"]);

      await git(join(home, "acme/app"), "worktree", "add", "--quiet", join(home, "globex/two"));
      await expect(destinationOf("globex/two/index.md")).rejects.toThrow("belongs to both");
    });

    test("refuses a folder that only claims to be a worktree", async () => {
      write({ "acme/app/.git/worktrees/fake/gitdir": join(home, "acme/elsewhere/.git") });
      write({
        "other/.git": `gitdir: ${join(home, "acme/app/.git/worktrees/fake")}\n`,
        "acme/elsewhere/.git": "x",
      });

      await expect(destinationOf("other/plan.md")).rejects.toThrow("doesn't list it");
    });

    test("ignores a Git remote that names another company", async () => {
      await git(join(home, "other"), "init", "--quiet");
      await git(join(home, "other"), "remote", "add", "origin", "https://example.com/acme/app");

      await expect(destinationOf("other/plan.md")).rejects.toThrow("isn't in a folder");
    });
  });

  describe("reading destinations", () => {
    test("accepts HTTPS destinations and treats a missing file as none", async () => {
      write({ "ok.json": JSON.stringify({ version: 2, destinations: [ACME, GLOBEX] }) });

      await expect(readDestinations(join(home, "ok.json"))).resolves.toStrictEqual([ACME, GLOBEX]);
      await expect(readDestinations(join(home, "none.json"))).resolves.toStrictEqual([]);
    });

    test.each([
      ["plain HTTP", { ...ACME, url: "http://artifacts.acme.example" }],
      ["a URL with a path", { ...ACME, url: "https://artifacts.acme.example/x" }],
      ["a relative root", { ...ACME, roots: ["acme"] }],
    ])("refuses %s", async (_name, destination) => {
      write({ "bad.json": JSON.stringify({ version: 2, destinations: [destination] }) });

      await expect(readDestinations(join(home, "bad.json"))).rejects.toThrow("is not valid");
    });

    test("refuses two destinations with one name", async () => {
      write({ "twice.json": JSON.stringify({ version: 2, destinations: [ACME, ACME] }) });

      await expect(readDestinations(join(home, "twice.json"))).rejects.toThrow("the same name");
    });
  });

  describe("taking a snapshot", () => {
    test("keeps ordinary files and leaves out private ones", async () => {
      write({
        "acme/site/index.md": "x",
        "acme/site/assets/app.js": "1",
        "acme/site/.env": "x",
        "acme/site/node_modules/a.js": "x",
        "acme/site/vendor/.git/config": "x",
        "acme/site/vendor/a.js": "x",
        "acme/site/twin.txt": "x",
      });
      linkSync(join(home, "acme/site/twin.txt"), join(home, "other/twin.txt"));
      symlinkSync(join(home, "other/plan.md"), join(home, "acme/site/link.md"));
      const { files, folder, skipped } = await snapshot("acme/site");

      expect(folder).toBe(true);
      expect(files.map(({ path }) => path)).toStrictEqual(["assets/app.js", "index.md"]);
      expect(skipped).toStrictEqual([".env", "link.md", "node_modules", "twin.txt", "vendor"]);
    });

    test("leaves out what Git ignores, unless that is what was named", async () => {
      write({
        "acme/app/.gitignore": "dist\n*.log\n",
        "acme/app/index.md": "x",
        "acme/app/run.log": "x",
        "acme/app/dist/index.html": "x",
        'acme/app/[a] "é".log': "x",
      });
      await git(join(home, "acme/app"), "init", "--quiet");
      const whole = await snapshot("acme/app");
      const built = await snapshot("acme/app/dist");

      expect(whole).toMatchObject({
        ignoredByGit: false,
        skipped: expect.arrayContaining([
          ".git",
          ".gitignore",
          '[a] "é".log',
          "dist/index.html",
          "run.log",
        ]) as unknown,
      });
      expect(whole.files.map(({ path }) => path)).toStrictEqual(["index.md"]);
      expect(built).toMatchObject({ ignoredByGit: true, skipped: [] });
      expect(built.files.map(({ path }) => path)).toStrictEqual(["index.html"]);
    });

    test("refuses a private file or a link that is named directly", async () => {
      write({ "acme/.env": "x", "acme/.config/a.txt": "x", "acme/twin.txt": "x" });
      symlinkSync(join(home, "acme/plan.md"), join(home, "acme/link.md"));
      linkSync(join(home, "acme/twin.txt"), join(home, "other/twin.txt"));

      await expect(snapshot("acme/.env")).rejects.toThrow("is hidden");
      await expect(snapshot("acme/.config/a.txt")).rejects.toThrow("is hidden");
      await expect(snapshot("acme/link.md")).rejects.toThrow("is a symbolic link");
      await expect(snapshot("acme/twin.txt")).rejects.toThrow("another hard link");
      await expect(snapshot("acme/../other/plan.md")).rejects.toThrow("isn't in a folder");
    });

    test("refuses a name that could not be published", async () => {
      write({ "acme/site/index.md": "x", "acme/site/a\nb.txt": "x" });

      await expect(snapshot("acme/site")).rejects.toThrow(
        String.raw`"a\nb.txt" has a backslash or control`,
      );
    });

    test("refuses too many files or bytes", async () => {
      write(
        Object.fromEntries(Array.from({ length: 501 }, (_, index) => [`acme/many/${index}`, "x"])),
      );
      write({ "acme/big/a": "", "acme/big/b": "", "acme/huge": "" });
      truncateSync(join(home, "acme/big/a"), 30 * 1024 * 1024);
      truncateSync(join(home, "acme/big/b"), 30 * 1024 * 1024);
      truncateSync(join(home, "acme/huge"), 50 * 1024 * 1024 + 1);

      await expect(snapshot("acme/many")).rejects.toThrow("has 501 files. The limit is 500.");
      await expect(snapshot("acme/big")).rejects.toThrow("That is 60 MB. The limit is 50 MB.");
      await expect(snapshot("acme/huge")).rejects.toThrow("is too large");
    });
  });

  describe("checking for secrets", () => {
    const files = [{ path: "a/b.md", bytes: new TextEncoder().encode("TOKEN") }] as const;

    test("reports where a secret is once, without the secret", async () => {
      await expect(findSecrets(files, findingTokens)).resolves.toStrictEqual([
        { path: "a/b.md", line: 1, rule: "token" },
      ]);
    });

    test("finds a secret in a file that Gitleaks skips by name", async () => {
      const [{ bytes }] = files;

      await expect(
        findSecrets([{ path: "logo.svg", bytes }], findingTokens),
      ).resolves.toStrictEqual([{ path: "logo.svg", line: 1, rule: "token" }]);
    });

    test("passes clean files", async () => {
      await expect(
        findSecrets(
          files,
          reporting(0, () => "[]"),
        ),
      ).resolves.toStrictEqual([]);
    });

    test.each([
      ["Gitleaks fails", reporting(1, () => "[]"), "could not check for secrets"],
      ["the report is empty", reporting(3, () => "[]"), "didn't say where"],
      [
        "Gitleaks and Nix are missing",
        async () => ({ stdout: "", stderr: "", code: 127, killed: false, truncated: false }),
        "Install it or Nix",
      ],
    ])("stops when %s", async (_name, exec, message) => {
      await expect(findSecrets(files, exec)).rejects.toThrow(message);
    });
  });
});
