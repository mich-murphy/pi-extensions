import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  linkedWorktree,
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import type { HostOptions } from "./support/host.ts";
import type { MenuView } from "./support/menu-driver.ts";

const override = "a docs/AGENTS.override.md";
const web = "web/AGENTS.md";
const claude = "z/CLAUDE.md";
const decoy = "near/NOTAGENTS.md";
const untracked = "untracked/CLAUDE.md";
const beyond = "limits/AGENTS.MD";
const missing = "missing/CLAUDE.MD";
const down = "\u001b[B";
const enter = "\r";
const escape = "\u001b";
const normalOrder = [claude, decoy, web, override, claude, beyond, missing];
const reverseOrder = [missing, beyond, claude, override, web, decoy, claude, override, web];
const ok = { stdout: "", stderr: "", code: 0, killed: false, truncated: false };

function gitCall(root: string) {
  return [
    "git",
    [
      "-C",
      root,
      "ls-files",
      "-z",
      "--",
      "*AGENTS.md",
      "*AGENTS.MD",
      "*AGENTS.override.md",
      "*CLAUDE.md",
      "*CLAUDE.MD",
    ],
    { timeout: 5000 },
  ];
}

function lines(menu: MenuView | undefined) {
  expect(menu).toBeDefined();
  return menu?.lines(110).map((line) => line.trim().replaceAll(/ +/gu, " ")) ?? [];
}

function rowText(menu: MenuView | undefined) {
  return lines(menu).filter((line) => / (?:On|Off)(?: |$)/u.test(line));
}

function loadedFiles(cwd: string, loaded: boolean) {
  return loaded ? [{ path: join(cwd, "AGENTS.md"), content: "Original Pi body" }] : [];
}

function deniedInstruction(label: string) {
  return {
    block: true,
    reason: `/skills blocked access to ${label}. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
  };
}

function expectedReads(selected: string) {
  return [override, web, claude, decoy, untracked, beyond, missing].map((path) =>
    path === selected ? deniedInstruction(selected) : undefined,
  );
}

const overrideRow = `${override} On “Fixture instruction body”`;
const webRow = `${web} On “Fixture instruction body”`;
const loadedRow = `${web} On`;
const claudeRow = `${claude} On “Fixture instruction body”`;
const beyondRow = `${beyond} On`;
const missingRow = `${missing} On`;

describe("Loaded and tracked instructions", () => {
  test("lists a loaded instruction with a nonstandard filename and refuses its read after saving Off", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const gitDir = mainCheckout(w.cwd);
    const cwd = join(w.cwd, "web");
    const loaded = writeInstruction(join(cwd, "project-rules.txt"), "# Web project rules\n");
    const host = hosts.create(cwd);
    host.start();
    host.options.contextFiles = [loaded];
    expect(host.prompt().options.contextFiles).toStrictEqual([loaded]);
    await expect(host.read(loaded.path)).resolves.toBeUndefined();

    const { menu, finished } = await host.command("", { columns: 110 });
    try {
      menu?.press(down, down, enter);
      expect(lines(menu)).toContain("Project instructions · all worktrees");
      expect(rowText(menu)).toStrictEqual(["→ web/project-rules.txt On “Web project rules”"]);
      menu?.press(enter);
      expect(rowText(menu)).toStrictEqual(["→ web/project-rules.txt Off “Web project rules”"]);
    } finally {
      menu?.press(escape, escape);
      await finished;
    }

    expect(readFileSync(join(w.agentDir, "pi-skills.json"), "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {},\n  "repositories": {\n    ${JSON.stringify(gitDir)}: {\n      "web/project-rules.txt": "disabled"\n    }\n  }\n}\n`,
    );
    await expect(host.read(loaded.path)).resolves.toStrictEqual(
      deniedInstruction("web/project-rules.txt"),
    );
    expect(host.notices).toStrictEqual([]);
  });

  test.each([
    [override, true, reverseOrder, 1, [loadedRow, overrideRow, beyondRow, missingRow, claudeRow]],
    [web, false, normalOrder, 3, [overrideRow, beyondRow, missingRow, webRow, claudeRow]],
    [claude, true, normalOrder, 4, [loadedRow, overrideRow, beyondRow, missingRow, claudeRow]],
  ] as const)(
    "displays tracked rows once and saves %s off without changing the prompt",
    async (selected, loaded, tracked, index, expectedRows) => {
      using w = workspace();
      using hosts = fakeHosts();
      const root = w.cwd;
      const cwd = join(root, "web");
      const gitDir = mainCheckout(join(w.root, "main"));
      linkedWorktree(root, gitDir);
      for (const path of [override, web, claude, decoy, untracked]) {
        writeInstruction(join(root, path));
      }
      writeFile(join(root, beyond), `${"\n".repeat(65_536)}# Not within the heading limit\n`);
      const project = writeSkill(join(cwd, "deploy/SKILL.md"), { description: "Deployment help" });
      const host = hosts.create(cwd, {
        exec: async () => ({ ...ok, stdout: `${tracked.join("\0")}\0` }),
      });
      host.start();
      const contextFiles = loadedFiles(cwd, loaded);
      host.options.contextFiles = contextFiles;
      host.options.skills = [project];
      const before = host.prompt();
      expect(before.options.contextFiles).toStrictEqual(contextFiles);
      expect(before.options.skills).toStrictEqual([]);
      expect(before.result).toBeUndefined();
      const { menu, finished } = await host.command("", { columns: 110 });
      try {
        expect(host.execCalls).toStrictEqual([gitCall(root)]);
        expect(lines(menu)).toContain("Project instructions 5 on");
        menu?.press(down, down, enter);
        expect(lines(menu)).toContain("Project instructions · all worktrees");
        expect(rowText(menu)).toStrictEqual([`→ ${expectedRows[0]}`, ...expectedRows.slice(1)]);
        menu?.press(...Array.from({ length: index }, () => down));
        expect(rowText(menu)[index]).toBe(`→ ${expectedRows[index]}`);
        menu?.press(enter);
        expect(rowText(menu)[index]).toBe(`→ ${selected} Off “Fixture instruction body”`);
        menu?.press(escape);
        expect(lines(menu)).toContain("→ Project instructions 4 on");
        menu?.press(down, enter);
        expect(lines(menu)).toContain("Project skills · all worktrees");
        expect(rowText(menu)).toStrictEqual(["→ deploy Off “Deployment help”"]);
      } finally {
        menu?.press(escape, escape);
        await finished;
      }
      const bytes = readFileSync(join(w.agentDir, "pi-skills.json"), "utf8");
      expect(bytes).toBe(
        `{\n  "version": 7,\n  "files": {},\n  "repositories": {\n    ${JSON.stringify(gitDir)}: {\n      "${selected}": "disabled"\n    }\n  }\n}\n`,
      );
      const after = host.prompt();
      expect(after.options.contextFiles).toStrictEqual(contextFiles);
      expect(after.options.skills).toStrictEqual([]);
      expect(after.result).toBeUndefined();
      await expect(
        Promise.all(
          [override, web, claude, decoy, untracked, beyond, missing].map(async (path) =>
            host.read(join(root, path)),
          ),
        ),
      ).resolves.toStrictEqual(expectedReads(selected));
      expect(host.notices).toStrictEqual([]);
    },
  );

  const failureCases: ReadonlyArray<readonly [string, boolean, NonNullable<HostOptions["exec"]>]> =
    [
      ["a nonzero exit", true, async () => ({ ...ok, code: 1, stdout: `${override}\0` })],
      [
        "an exec rejection",
        true,
        async () => {
          throw new Error("Could not launch Git");
        },
      ],
      ["no repository", false, async () => ({ ...ok, stdout: `${override}\0` })],
    ];

  test.each(failureCases)(
    "keeps loaded instructions but adds no tracked rows with %s",
    async (_name, repository, exec) => {
      using w = workspace();
      using hosts = fakeHosts();
      const cwd = trackedFixture(w.cwd, repository);
      const host = hosts.create(cwd, { exec });
      host.start();
      host.options.contextFiles = [writeInstruction(join(cwd, "AGENTS.md"), "# Loaded rules\n")];
      const { menu, finished } = await host.command("", { columns: 110 });
      try {
        const expected = failureExpectations(w.cwd, repository);
        expect(host.execCalls).toStrictEqual(expected.calls);
        expect(lines(menu)).toContain("Project instructions 1 on");
        menu?.press(down, down, enter);
        expect(rowText(menu)).toStrictEqual([`→ ${expected.label} On “Loaded rules”`]);
      } finally {
        menu?.press(escape, escape);
        await finished;
      }
      expect(existsSync(join(w.agentDir, "pi-skills.json"))).toBe(false);
      expect(host.notices).toStrictEqual([]);
    },
  );
});

function trackedFixture(root: string, repository: boolean) {
  if (repository) {
    mainCheckout(root);
  }
  writeInstruction(join(root, override));
  return join(root, "web");
}

function failureExpectations(root: string, repository: boolean) {
  return repository ? { calls: [gitCall(root)], label: web } : { calls: [], label: "AGENTS.md" };
}
