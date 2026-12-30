import { copyFileSync, linkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { expect, describe, test } from "vitest";
import { disabledResourceMatcher } from "../guard.ts";
import { resourcePathId } from "../resource-path.ts";
import { toggleResources } from "../resources.ts";
import type { ToggleResource } from "../resources.ts";
import {
  linkedWorktree,
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import { skill } from "./support/inputs.ts";
import { overrides } from "./support/store.ts";

const noManualSkills = new Set<string>();

function row(path: string, label: string, kind: ToggleResource["kind"] = "skill"): ToggleResource {
  return {
    id: resourcePathId(path, "/"),
    kind,
    origin: "project",
    label,
    description: "",
    editability: "editable",
  };
}

describe("Disabled resource matching", () => {
  test.each([
    {
      base: "outer",
      levels: [
        ["", "repeat", false, 0],
        ["inner", "repeat", true, 1],
      ] as const,
      names: ['skill "repeat"', undefined],
    },
    {
      base: "outer space",
      levels: [
        ["", "outer", true, 1],
        ["inner", "inner", false, 0],
      ] as const,
      names: [undefined, 'skill "inner"'],
    },
    {
      base: "outer-é",
      levels: [
        ["", "root", false, 3],
        ["a", "a", true, 2],
        ["a/b", "b", false, 0],
        ["a/b/c", "c", true, 4],
        ["a/b/c/d", "d", false, 1],
      ] as const,
      names: ['skill "root"', undefined, 'skill "b"', undefined, 'skill "d"'],
    },
  ])("uses the nearest owner's choice under $base", ({ base, levels, names }) => {
    using w = workspace();
    const items = levels.map(([level, label, on, rank]) => {
      const dir = join(w.cwd, base, level);
      return { dir, item: row(join(dir, "SKILL.md"), label), on, rank };
    });
    const state = overrides(items.filter(({ on }) => on).map(({ item }) => [item.id, "enabled"]));
    const loaded = items.toSorted((a, b) => a.rank - b.rank).map(({ item }) => item);
    const match = disabledResourceMatcher(loaded, state, noManualSkills).match;

    expect(items.map(({ item }) => match(item.id))).toStrictEqual(names);
    expect(items.map(({ dir }) => match(join(dir, "refs/page.md")))).toStrictEqual(names);
    expect(match(join(w.cwd, `${base}-sibling/SKILL.md`))).toBeUndefined();
  });

  test("distinguishes standalone files, exact instructions and saved skill directories", () => {
    using w = workspace();
    const outer = row(join(w.cwd, "outer/SKILL.md"), "outer");
    const manual = row(join(w.cwd, "outer/manual.md"), "manual");
    const rules = row(join(w.cwd, "instructions/AGENTS.md"), "rules", "instruction");
    const custom = row(join(w.cwd, "instructions/project-rules.txt"), "custom", "instruction");
    const unloaded = join(w.cwd, "unloaded.txt");
    const match = disabledResourceMatcher(
      [outer, manual, rules, custom],
      overrides([
        [manual.id, "enabled"],
        [rules.id, "disabled"],
        [custom.id, "disabled"],
        [unloaded, "disabled"],
        [join(w.cwd, "outer-persisted/SKILL.md"), "disabled"],
      ]),
      noManualSkills,
    ).match;

    expect(match(join(w.cwd, "outer/refs/page.md"))).toBe('skill "outer"');
    expect(match(manual.id)).toBeUndefined();
    expect(match(rules.id)).toBe(join(w.cwd, "instructions/AGENTS.md"));
    expect(match(join(w.cwd, "instructions/nested/AGENTS.md"))).toBeUndefined();
    expect(match(custom.id)).toBe(join(w.cwd, "instructions/project-rules.txt"));
    expect(match(unloaded)).toBeUndefined();
    expect(match(join(w.cwd, "outer-persisted/refs/page.md"))).toBe('skill "outer-persisted"');
  });

  test("uses the first loaded row across worktrees but not unrelated repositories", () => {
    using w = workspace();
    const main = join(w.cwd, "main");
    const child = join(main, ".worktrees/worker3");
    const other = join(w.cwd, "other");
    const common = mainCheckout(main);
    linkedWorktree(child, common);
    mainCheckout(other);
    const path = ".agents/skills/deploy/SKILL.md";
    const first = row(join(child, path), "first");
    const second = row(join(main, path), "second");
    const state = overrides();
    const targets = [first.id, second.id, join(other, path)];

    const firstMatch = disabledResourceMatcher([first, second], state, noManualSkills).match;
    const secondMatch = disabledResourceMatcher([second, first], state, noManualSkills).match;
    expect(targets.map((target) => firstMatch(target))).toStrictEqual([
      'skill "first"',
      'skill "first"',
      undefined,
    ]);
    expect(targets.map((target) => secondMatch(target))).toStrictEqual([
      'skill "second"',
      'skill "second"',
      undefined,
    ]);
  });

  test("protects hard-linked primary files by identity rather than bytes", () => {
    using w = workspace();
    const main = join(w.cwd, "main");
    const common = mainCheckout(main);
    const other = join(w.cwd, "other");
    const rules = writeInstruction(join(main, "AGENTS.md"));
    const deploy = writeSkill(join(main, ".agents/skills/deploy/SKILL.md"));
    const web = writeFile(join(main, "web/AGENTS.md"), "Nested rules");
    const plain = writeFile(join(other, "plain.md"), "Plain bytes");
    const notes = join(other, "notes.md");
    const skillCopy = join(other, "skill-copy.md");
    const webCopy = join(other, "web-copy.md");
    const plainCopy = join(other, "plain-copy.md");
    const ordinaryCopy = join(other, "ordinary-copy.md");
    linkSync(rules.path, notes);
    linkSync(deploy.filePath, skillCopy);
    linkSync(web, webCopy);
    linkSync(plain, plainCopy);
    copyFileSync(rules.path, ordinaryCopy);
    const resources = toggleResources(
      { cwd: main, contextFiles: [rules], skills: [deploy] },
      new Set(),
    );
    const off = overrides(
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
    );
    const on = overrides([], new Map([[common, new Map([["AGENTS.md", "enabled"]])]]));

    const match = disabledResourceMatcher(resources, off, noManualSkills).match;
    expect(
      [notes, skillCopy, webCopy, plain, plainCopy, ordinaryCopy].map((path) => match(path)),
    ).toStrictEqual([
      "AGENTS.md",
      'skill "deploy"',
      "web/AGENTS.md",
      undefined,
      undefined,
      undefined,
    ]);
    expect(disabledResourceMatcher(resources, on, noManualSkills).match(notes)).toBeUndefined();
  });

  test("protects the real skill directory when the loaded path is a symlink", () => {
    using w = workspace();
    const item = writeSkill(join(w.cwd, "target/SKILL.md"), { name: "linked" });
    const refs = writeFile(join(w.cwd, "target/references/steps.md"), "Steps");
    const alias = join(w.cwd, "other/linked-skill");
    writeFile(join(w.cwd, "other/README.md"), "Public");
    symlinkSync(join(w.cwd, "target"), alias);
    const resources = toggleResources(
      { cwd: w.cwd, skills: [skill(join(alias, "SKILL.md"), { name: "linked" })] },
      new Set(),
    );
    const match = disabledResourceMatcher(resources, overrides(), noManualSkills).match;

    expect(
      [item.filePath, refs, join(alias, "SKILL.md"), join(alias, "references/steps.md")].map(
        (path) => match(path),
      ),
    ).toStrictEqual(['skill "linked"', 'skill "linked"', 'skill "linked"', 'skill "linked"']);
  });
});
