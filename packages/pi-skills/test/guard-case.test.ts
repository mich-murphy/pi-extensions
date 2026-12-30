import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { disabledResourceMatcher } from "../guard.ts";
import { toggleResources } from "../resources.ts";
import {
  linkedWorktree,
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { MemoryStore, overrides } from "./support/store.ts";

function temporaryFilesIgnoreCase() {
  using w = workspace();
  writeFile(join(w.cwd, "probe"), "case probe");
  return existsSync(join(w.cwd, "PROBE"));
}

function options(root: string) {
  const contextFiles = [
    writeInstruction(join(root, "AGENTS.md")),
    writeInstruction(join(root, "web/AGENTS.md")),
  ];
  const skills = [writeSkill(join(root, ".agents/skills/deploy/SKILL.md"))];
  writeFile(join(root, ".agents/skills/deploy/references/steps.md"), "Private steps");
  writeFile(join(root, "README.md"), "Public readme");
  return { contextFiles, skills };
}

function caseFixture(cwd: string) {
  const child = join(cwd, ".worktrees/worker3");
  const other = join(cwd, "other");
  const common = mainCheckout(cwd);
  linkedWorktree(child, common);
  mainCheckout(other);
  options(other);
  return {
    child,
    other,
    mainOptions: options(cwd),
    childOptions: options(child),
    state: overrides(
      [],
      new Map([
        [
          common,
          new Map([
            ["AGENTS.md", "disabled"],
            ["web/AGENTS.md", "disabled"],
          ]),
        ],
      ]),
    ),
  };
}

const suffix =
  ". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.";
const rulesRefusal = { block: true, reason: `/skills blocked access to AGENTS.md${suffix}` };
const skillRefusal = { block: true, reason: `/skills blocked access to skill "deploy"${suffix}` };

const ignoresCase = temporaryFilesIgnoreCase();

describe("Filesystem case identity", () => {
  test.runIf(ignoresCase)("matches case aliases and existing ancestors in either worktree", () => {
    using w = workspace();
    const { child, other, mainOptions, state } = caseFixture(w.cwd);
    const resources = toggleResources({ cwd: w.cwd, ...mainOptions }, new Set());
    const match = disabledResourceMatcher(resources, state, new Set()).match;
    const aliases = [
      ["agents.md", "AGENTS.md"],
      ["Agents.Md", "AGENTS.md"],
      ["WEB/agents.md", "web/AGENTS.md"],
      [".AGENTS/skills/DEPLOY/SKILL.md", 'skill "deploy"'],
      [".agents/skills/deploy/skill.md", 'skill "deploy"'],
      [".Agents/Skills/Deploy/References/STEPS.md", 'skill "deploy"'],
      [".AGENTS/skills/DEPLOY/missing/notes.md", 'skill "deploy"'],
      ["readme.md", undefined],
    ] as const;

    for (const [path, expected] of aliases) {
      expect({ path, result: match(join(w.cwd, path)) }).toStrictEqual({ path, result: expected });
      expect({ path, result: match(join(child, path)) }).toStrictEqual({ path, result: expected });
      expect(match(join(other, path))).toBeUndefined();
    }
  });

  test.runIf(ignoresCase)(
    "refuses case aliases through the main and child read hooks",
    async () => {
      using w = workspace();
      using hosts = fakeHosts();
      const { child, mainOptions, childOptions, state } = caseFixture(w.cwd);
      const store = new MemoryStore(state);
      const main = hosts.create(w.cwd, { store });
      main.start();
      main.options = { cwd: w.cwd, ...mainOptions };
      main.prompt();
      const worker = hosts.create(child, { store });
      worker.start({ parentSession: "offline-parent" });
      worker.options = { cwd: child, ...childOptions };
      worker.prompt();

      await expect(main.read("agents.md")).resolves.toStrictEqual(rulesRefusal);
      await expect(worker.read(".AGENTS/skills/x/../deploy/SKILL.md")).resolves.toStrictEqual(
        skillRefusal,
      );
      await expect(worker.read(".AGENTS/skills/DEPLOY/SKILL.md")).resolves.toStrictEqual(
        skillRefusal,
      );
      await expect(main.read("readme.md")).resolves.toBeUndefined();
    },
  );

  test.runIf(!ignoresCase)(
    "keeps separately existing case-only spellings distinct in matching and read hooks",
    async () => {
      using w = workspace();
      using hosts = fakeHosts();
      const { child, mainOptions, childOptions, state } = caseFixture(w.cwd);
      writeFile(join(w.cwd, "agents.md"), "Public lowercase rules");
      writeFile(join(child, ".agents/skills/DEPLOY/SKILL.md"), "Public uppercase deploy");
      const resources = toggleResources({ cwd: w.cwd, ...mainOptions }, new Set());
      const match = disabledResourceMatcher(resources, state, new Set()).match;
      const store = new MemoryStore(state);
      const main = hosts.create(w.cwd, { store });
      main.start();
      main.options = { cwd: w.cwd, ...mainOptions };
      main.prompt();
      const worker = hosts.create(child, { store });
      worker.start({ parentSession: "offline-parent" });
      worker.options = { cwd: child, ...childOptions };
      worker.prompt();

      expect(match(join(w.cwd, "AGENTS.md"))).toBe("AGENTS.md");
      expect(match(join(w.cwd, "agents.md"))).toBeUndefined();
      expect(match(join(child, ".agents/skills/deploy/SKILL.md"))).toBe('skill "deploy"');
      expect(match(join(child, ".agents/skills/DEPLOY/SKILL.md"))).toBeUndefined();
      await expect(main.read("AGENTS.md")).resolves.toStrictEqual(rulesRefusal);
      await expect(main.read("agents.md")).resolves.toBeUndefined();
      await expect(worker.read(".agents/skills/x/../deploy/SKILL.md")).resolves.toStrictEqual(
        skillRefusal,
      );
      await expect(worker.read(".agents/skills/DEPLOY/SKILL.md")).resolves.toBeUndefined();
      await expect(main.read("README.md")).resolves.toBeUndefined();
    },
  );
});
