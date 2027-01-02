import fs, {
  closeSync,
  copyFileSync,
  fstatSync,
  linkSync,
  openSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, parse } from "node:path";
import { expect, describe, test, vi } from "vitest";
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

function trackStats(
  scope: DisposableStack,
  identities: ReadonlyMap<fs.PathLike, bigint> = new Map(),
) {
  const stat = fs.statSync;
  const probe = vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
    const stats = stat(path, options);
    const identity = identities.get(path);
    if (stats !== undefined && identity !== undefined) {
      Object.defineProperty(stats, "ino", {
        value: typeof stats.ino === "bigint" ? identity : Number(identity),
      });
    }
    return stats;
  });
  scope.defer(() => {
    probe.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return probe;
}

function simulateConcurrentUnlink(
  scope: DisposableStack,
  target: string,
  unlinked: fs.BigIntStats,
) {
  const stat = fs.statSync;
  const spy = vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
    if (path === target && options?.bigint === true) {
      return unlinked;
    }
    return stat(path, options);
  });
  scope.defer(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return spy;
}

function failRootRealpath(root: string) {
  const native = realpathSync.native;
  return vi.spyOn(realpathSync, "native").mockImplementation((candidate, options) => {
    if (String(candidate) === root) {
      throw new Error("unable to resolve the root");
    }
    return native(candidate, options);
  });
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

  test("checks all aliases even when the first hard-link candidate is enabled", () => {
    using w = workspace();
    const enabled = row(writeFile(join(w.cwd, "a", "on.md"), "shared bytes"), "on");
    const disabledPath = join(w.cwd, "b", "AGENTS.md");
    writeFile(join(w.cwd, "b", "README.md"), "unrelated");
    linkSync(enabled.id, disabledPath);
    const alias = join(w.cwd, "alias.md");
    linkSync(enabled.id, alias);
    const match = disabledResourceMatcher(
      [enabled],
      overrides([
        [enabled.id, "enabled"],
        [disabledPath, "disabled"],
      ]),
      noManualSkills,
    ).match;
    expect(match(alias)).toBe(disabledPath);
    expect(match(join(w.cwd, "b", "README.md"))).toBeUndefined();
  });

  test("refuses a disabled standalone skill but leaves its siblings unrestricted", () => {
    using w = workspace();
    const standalone = row(writeFile(join(w.cwd, "..not-parent-é.md"), "skill"), "standalone");
    const neighbour = writeFile(join(w.cwd, "ordinary.md"), "not a skill");
    const match = disabledResourceMatcher([standalone], overrides(), noManualSkills).match;
    expect(match(`${w.cwd}/sub/../..not-parent-é.md`)).toBe('skill "standalone"');
    expect(match(neighbour)).toBeUndefined();
  });

  test("resolves a symlinked parent when the read target no longer exists", () => {
    using w = workspace();
    const skillFile = row(writeFile(join(w.cwd, "private/SKILL.md"), "private"), "private");
    const alias = join(w.cwd, "linked directory");
    symlinkSync("private", alias);
    const match = disabledResourceMatcher([skillFile], overrides(), noManualSkills).match;
    using realpath = vi.spyOn(realpathSync, "native");
    const missing = join(alias, "references", "missing.md");
    expect(match(missing)).toBe('skill "private"');
    expect(realpath.mock.calls.filter(([path]) => path === missing)).toStrictEqual([[missing]]);
  });

  test("keeps a disabled instruction inaccessible through a directory alias after it is removed", () => {
    using w = workspace();
    const target = row(writeFile(join(w.cwd, "rules/AGENTS.md"), "rules"), "rules", "instruction");
    const alias = join(w.cwd, "alias");
    symlinkSync("rules", alias);
    const match = disabledResourceMatcher(
      [target],
      overrides([[target.id, "disabled"]]),
      noManualSkills,
    ).match;
    unlinkSync(target.id);
    expect(match(join(alias, "AGENTS.md"))).toBe(target.id);
  });

  test("keeps the exact disabled instruction when an enabled loaded alias has the same real path", () => {
    using w = workspace();
    const target = row(writeFile(join(w.cwd, "AGENTS.md"), "rules"), "disabled", "instruction");
    const alias = row(join(w.cwd, "rules-symlink.md"), "enabled", "instruction");
    symlinkSync(target.id, alias.id);
    const store = overrides([
      [target.id, "disabled"],
      [alias.id, "enabled"],
    ]);
    const match = disabledResourceMatcher([alias, target], store, noManualSkills).match;
    expect(match(target.id)).toBe(target.id);
  });

  test("names the lexical owner when a symlink inside a skill points to another primary skill file", () => {
    using w = workspace();
    const lexical = row(writeFile(join(w.cwd, "léxical/SKILL.md"), "local"), "lexical");
    const target = row(writeFile(join(w.cwd, "target/SKILL.md"), "target"), "target");
    const alias = join(w.cwd, "léxical", "..reference.md");
    symlinkSync(target.id, alias);
    const match = disabledResourceMatcher([lexical, target], overrides(), noManualSkills).match;
    expect(match(alias)).toBe('skill "lexical"');
  });

  test("does not repeat an unchanged path's permission decision", () => {
    using w = workspace();
    const target = row(writeFile(join(w.cwd, "name-é.md"), "skill"), "name");
    const allow = vi.fn<NonNullable<Parameters<typeof disabledResourceMatcher>[3]>>(() => false);
    const match = disabledResourceMatcher([target], overrides(), noManualSkills, allow).match;
    expect(match(target.id)).toBeUndefined();
    expect(allow).toHaveBeenCalledExactlyOnceWith(target);
  });

  test("does not confuse distinct hard links whose inode numbers round to the same JavaScript number", () => {
    using w = workspace();
    const target = row(writeFile(join(w.cwd, "AGENTS.md"), "rules"), "rules", "instruction");
    const alias = join(w.cwd, "linked.md");
    const publicFile = writeFile(join(w.cwd, "public.md"), "public");
    const publicAlias = join(w.cwd, "public alias.md");
    linkSync(target.id, alias);
    linkSync(publicFile, publicAlias);
    const wide = 2n ** 53n;
    using scope = new DisposableStack();
    trackStats(
      scope,
      new Map([
        [target.id, wide],
        [alias, wide],
        [publicAlias, wide + 1n],
      ]),
    );
    const match = disabledResourceMatcher(
      [target],
      overrides([[target.id, "disabled"]]),
      noManualSkills,
    ).match;
    expect(match(alias)).toBe(target.id);
    expect(match(publicAlias)).toBeUndefined();
  });

  test.each(["single file", "directory"] as const)(
    "does not search hard-link candidates for an unrelated %s",
    (kind) => {
      using w = workspace();
      const target = row(writeFile(join(w.cwd, "AGENTS.md"), "rules"), "rules", "instruction");
      writeFile(join(w.cwd, "public", "index.md"), "unrelated");
      const request = {
        "single file": join(w.cwd, "public", "index.md"),
        directory: join(w.cwd, "public"),
      }[kind];
      using scope = new DisposableStack();
      const stats = trackStats(scope);
      const match = disabledResourceMatcher([target], undefined, noManualSkills).match;
      expect(match(request)).toBeUndefined();
      expect(stats).not.toHaveBeenCalledWith(target.id, { bigint: true });
    },
  );

  test("does not search hard-link candidates after an observed unlink drops the link count to zero", () => {
    using w = workspace();
    using scope = new DisposableStack();
    const protectedFile = row(writeFile(join(w.cwd, "AGENTS.md"), "rules"), "rules", "instruction");
    const removed = writeFile(join(w.cwd, "unlinked.md"), "not managed");
    const fd = openSync(removed, "r");
    scope.defer(() => {
      closeSync(fd);
    });
    unlinkSync(removed);
    const unlinked = fstatSync(fd, { bigint: true });
    expect(unlinked.nlink).toBe(0n);
    const stats = simulateConcurrentUnlink(scope, removed, unlinked);
    expect(
      disabledResourceMatcher([protectedFile], undefined, noManualSkills).match(removed),
    ).toBeUndefined();
    expect(stats).not.toHaveBeenCalledWith(protectedFile.id, { bigint: true });
  });

  test("terminates at the root even when the filesystem cannot resolve it", () => {
    using w = workspace();
    const root = parse(w.cwd).root;
    using probe = failRootRealpath(root);
    const match = disabledResourceMatcher([], undefined, noManualSkills).match;
    expect(match(root)).toBeUndefined();
    expect(probe).toHaveBeenCalledWith(root);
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
