import { copyFileSync, linkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test, vi } from "vitest";
import { RepositoryLocator } from "../repository.ts";
import type { ToggleValue } from "../resources.ts";
import { ToggleStateUnavailable } from "../state.ts";
import {
  linkedWorktree,
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { skill } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

function refusal(name: string, prefix = "") {
  return {
    block: true,
    reason: `${prefix}/skills blocked access to ${name}. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
  };
}

function indexFixture(cwd: string, inGit: boolean) {
  const rules = writeInstruction(join(cwd, "AGENTS.md"));
  const common = inGit ? mainCheckout(cwd) : undefined;
  return {
    rules,
    blocked: refusal(inGit ? "AGENTS.md" : rules.path),
    choice: (value: ToggleValue) =>
      common === undefined
        ? overrides([[rules.path, value]])
        : overrides([], new Map([[common, new Map([["AGENTS.md", value]])]])),
  };
}

describe("Guarded read hook", () => {
  test("refuses disabled main and worktree resources, not enabled or unrelated files", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const main = w.cwd;
    const child = join(main, ".worktrees/worker3");
    const common = mainCheckout(main);
    linkedWorktree(child, common);
    const rules = writeInstruction(join(main, "AGENTS.md"));
    const web = writeInstruction(join(main, "web/AGENTS.md"));
    const deploy = writeSkill(join(main, ".agents/skills/deploy/SKILL.md"));
    const childRules = writeFile(join(child, "AGENTS.md"), "Child rules");
    const childDeploy = writeFile(join(child, ".agents/skills/deploy/SKILL.md"), "Child deploy");
    writeFile(join(child, "README.md"), "Public");
    const store = new MemoryStore(
      overrides([], new Map([[common, new Map([["AGENTS.md", "disabled"]])]])),
    );
    const host = hosts.create(main, { store });
    host.start();
    host.options.contextFiles = [rules, web];
    host.options.skills = [deploy];
    host.prompt();

    await expect(host.read("AGENTS.md")).resolves.toStrictEqual(refusal("AGENTS.md"));
    await expect(host.read(childRules)).resolves.toStrictEqual(refusal("AGENTS.md"));
    await expect(host.read(childDeploy)).resolves.toStrictEqual(refusal('skill "deploy"'));
    await expect(host.read("web/AGENTS.md")).resolves.toBeUndefined();
    await expect(host.read(".worktrees/worker3/README.md")).resolves.toBeUndefined();
  });

  test("guards tracked nested instructions of either extension case only when saved Off", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const common = mainCheckout(w.cwd);
    const paths = [
      "docs/lower/AGENTS.md",
      "docs/lower/CLAUDE.md",
      "docs/upper/AGENTS.MD",
      "docs/upper/CLAUDE.MD",
    ];
    for (const path of paths) {
      writeFile(join(w.cwd, path), "Tracked instructions");
    }
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, {
      store,
      exec: async () => ({
        stdout: `${paths.join("\0")}\0`,
        stderr: "",
        code: 0,
        killed: false,
        truncated: false,
      }),
    });
    host.start();
    const { menu, finished } = await host.command();
    menu?.press("\u001b[B", "\u001b[B", "\r");
    const rows = menu?.lines().filter((line) => line.includes("docs/"));
    menu?.press("\u001b", "\u001b");
    await finished;
    expect(rows?.map((line) => /(?<path>docs\/\S+)\s+On/u.exec(line)?.groups?.path)).toStrictEqual(
      paths,
    );
    expect(host.execCalls).toStrictEqual([
      [
        "git",
        [
          "-C",
          w.cwd,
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
      ],
    ]);
    expect(host.prompt().options.contextFiles).toStrictEqual([]);

    for (const path of paths) {
      await expect(host.read(path)).resolves.toBeUndefined();
    }
    store.state = overrides(
      [],
      new Map([[common, new Map(paths.map((path) => [path, "disabled"]))]]),
    );
    for (const path of paths) {
      await expect(host.read(path)).resolves.toStrictEqual(refusal(path));
    }
    store.state = overrides(
      [],
      new Map([[common, new Map(paths.map((path) => [path, "enabled"]))]]),
    );
    for (const path of paths) {
      await expect(host.read(path)).resolves.toBeUndefined();
    }
  });

  test.each([
    { session: "main", header: {} },
    { session: "child with an offline parent", header: { parentSession: "missing-parent" } },
    {
      session: "fork",
      header: { reason: "fork" as const, parentSession: "/offline/source.jsonl" },
    },
  ])(
    "only loads policy for string paths on the read tool in a $session session",
    async ({ header }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const target = writeSkill(join(w.cwd, "deploy/SKILL.md"));
      const alias = join(w.cwd, "alias.md");
      const enabled = writeFile(join(w.cwd, "open.md"), "Public");
      symlinkSync(target.filePath, alias);
      const store = new MemoryStore();
      const host = hosts.create(w.cwd, { store });
      host.start(header);
      host.options.skills = [target];
      host.prompt();
      const before = store.reads;

      for (const [tool, input] of [
        ["read", {}],
        ["read", { path: 7 }],
        ["read", { path: null }],
        ["read", { path: [alias] }],
        ["bash", { command: `cat '${alias}'` }],
        ["Bash", { command: `cat '${target.filePath}'` }],
        ["bash", { command: `head -n 2 '${target.filePath}' '${alias}'` }],
        ["bash", { command: `sort '${enabled}' '${target.filePath}' '${alias}'` }],
        ["bash", { command: `wc -l '${target.filePath}'` }],
        ["bash", { command: "pwd" }],
        ["edit", { path: alias }],
        ["write", { path: alias }],
        ["grep", { path: alias }],
        ["find", { path: alias }],
        ["ls", { path: alias }],
      ] as const) {
        await expect(host.call(tool, input)).resolves.toBeUndefined();
      }
      expect(store.reads).toBe(before);
      await expect(host.read(alias)).resolves.toStrictEqual(refusal('skill "deploy"'));
      expect(store.reads).toBe(before + 1);
    },
  );

  test.each([
    {
      variant: "hostile label with credentials and a long tail",
      label: `beta \u001b\u202e https://user:password@example.com/?token=secret ${"x".repeat(1000)}`,
      safe: `skill "beta \\u001b\\u202e [URL omitted] ${"x".repeat(470)}...`,
    },
    {
      variant: "mixed-case URL and a short Unicode tail",
      label: "beta \u0007\u2067 HtTp://example.invalid/private-token 界é",
      safe: String.raw`skill "beta \u0007\u2067 [URL omitted] 界é"`,
    },
  ])("scrubs a $variant in the actual refusal", async ({ label, safe }) => {
    using w = workspace();
    using hosts = fakeHosts();
    const item = skill(join(w.cwd, "beta/SKILL.md"), { name: label });
    const store = new MemoryStore(overrides([[item.filePath, "disabled"]]));
    const host = hosts.create(w.cwd, { store });
    host.start({ parentSession: "missing-parent" });
    host.options.skills = [item];
    host.prompt();

    await expect(host.read(item.filePath)).resolves.toStrictEqual(refusal(safe));
    await expect(host.read("README.md")).resolves.toBeUndefined();
    store.state = overrides([[item.filePath, "enabled"]]);
    await expect(host.read(item.filePath)).resolves.toBeUndefined();
    store.loadError = new ToggleStateUnavailable("load", "/state.json", "EACCES", undefined);
    await expect(host.read(item.filePath)).resolves.toStrictEqual(
      refusal(safe, "pi-skills could not read its settings. "),
    );
  });

  test.each([
    {
      choice: "disabled" as const,
      expected: refusal('skill "target"'),
      scopedResult: refusal('skill "@scoped"'),
    },
    { choice: "enabled" as const, expected: undefined, scopedResult: undefined },
  ])(
    "uses the target's $choice choice through real aliases",
    async ({ choice, expected, scopedResult }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const dir = join(w.cwd, "target space-é");
      const target = writeSkill(join(dir, "SKILL.md"), { name: "target" });
      const steps = writeFile(join(dir, "references/steps.md"), "Private steps");
      const publicSkill = writeSkill(join(w.cwd, "public/SKILL.md"));
      const scoped = writeSkill(join(w.cwd, "@scoped/SKILL.md"));
      const rules = writeInstruction(join(w.cwd, "AGENTS.md"));
      const outside = join(w.root, "other");
      const publicFile = writeFile(join(outside, "README.md"), "Public");
      symlinkSync(dir, join(outside, "linked-skill"));
      symlinkSync(steps, join(w.cwd, "public/steps.md"));
      symlinkSync(rules.path, join(outside, "rules-link.md"));
      symlinkSync(publicFile, join(outside, "readme-link.md"));
      symlinkSync(join(outside, "missing.md"), join(outside, "dangling-readme.md"));
      linkSync(target.filePath, join(outside, "hard.md"));
      copyFileSync(target.filePath, join(outside, "copy.md"));
      const host = hosts.create(w.cwd, {
        store: new MemoryStore(
          overrides([
            [target.filePath, choice],
            [scoped.filePath, choice],
            [publicSkill.filePath, "enabled"],
            [rules.path, "disabled"],
          ]),
        ),
      });
      host.start();
      host.options.skills = [target, publicSkill, scoped];
      host.options.contextFiles = [rules];
      host.prompt();

      for (const path of [
        target.filePath,
        steps,
        pathToFileURL(target.filePath).href,
        "./target space-é/references/steps.md",
        "target\u00a0space-é/SKILL.md",
        "target\u2003space-é/SKILL.md",
        "target\u3000space-é/SKILL.md",
        join(outside, "linked-skill/SKILL.md"),
        join(outside, "linked-skill/references/steps.md"),
        "public/steps.md",
        join(outside, "hard.md"),
      ]) {
        await expect(host.read(path)).resolves.toStrictEqual(expected);
      }
      await expect(host.read(join(outside, "rules-link.md"))).resolves.toStrictEqual(
        refusal(join(w.cwd, "AGENTS.md")),
      );
      await expect(host.read("@scoped/SKILL.md")).resolves.toStrictEqual(scopedResult);
      for (const path of [
        join(outside, "copy.md"),
        join(outside, "readme-link.md"),
        join(outside, "dangling-readme.md"),
        "public/SKILL.md",
      ]) {
        await expect(host.read(path)).resolves.toBeUndefined();
      }
    },
  );

  test("keeps a leading at sign literal for protected and enabled paths", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const scoped = writeSkill(join(w.cwd, "@scoped/secret/SKILL.md"), { name: "scoped-secret" });
    writeFile(join(w.cwd, "@scoped/secret/references/steps.md"), "Private steps");
    writeFile(join(w.cwd, "@scoped/README.md"), "Public");
    const stripped = writeSkill(join(w.cwd, ".agents/skills/deploy/SKILL.md"));
    const literal = writeSkill(join(w.cwd, "@.agents/skills/deploy/SKILL.md"));
    const host = hosts.create(w.cwd, {
      store: new MemoryStore(overrides([[literal.filePath, "enabled"]])),
    });
    host.start();
    host.options.skills = [scoped, stripped, literal];
    host.prompt();

    await expect(host.read("@scoped/secret/SKILL.md")).resolves.toStrictEqual(
      refusal('skill "scoped-secret"'),
    );
    await expect(host.read("@scoped/secret/references/steps.md")).resolves.toStrictEqual(
      refusal('skill "scoped-secret"'),
    );
    await expect(host.read("@scoped/README.md")).resolves.toBeUndefined();
    await expect(host.read("@.agents/skills/deploy/SKILL.md")).resolves.toBeUndefined();
    await expect(host.read(`@${stripped.filePath}`)).resolves.toBeUndefined();
    await expect(host.read(stripped.filePath)).resolves.toStrictEqual(refusal('skill "deploy"'));
  });

  test("leaves a malformed file URL to Pi without opening policy", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const item = writeSkill(join(w.cwd, "%zz/SKILL.md"), { name: "percent" });
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    host.start();
    host.options.skills = [item];
    host.prompt();
    const before = store.reads;

    await expect(host.read("file:///%zz/SKILL.md")).resolves.toBeUndefined();
    expect(store.reads).toBe(before);
    await expect(host.read(pathToFileURL(item.filePath).href)).resolves.toStrictEqual(
      refusal('skill "percent"'),
    );
  });

  test.each([
    { layout: "a directory outside Git", inGit: false },
    { layout: "a Git checkout", inGit: true },
  ])(
    "reuses the loaded index in $layout without reusing choices or a superseded inventory",
    async ({ inGit }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const { rules, blocked, choice } = indexFixture(w.cwd, inGit);
      const store = new MemoryStore();
      const host = hosts.create(w.cwd, { store });
      host.start();
      const sentinel = writeSkill(join(w.cwd, "sentinel/SKILL.md"));
      host.options.contextFiles = [rules];
      host.options.skills = [sentinel];
      host.prompt();
      const before = store.reads;
      using locations = vi.spyOn(RepositoryLocator.prototype, "locate");
      const inventoryLookups = (id: string) =>
        locations.mock.calls.filter(([path]) => path === id).length;

      await expect(host.read(rules.path)).resolves.toBeUndefined();
      expect(inventoryLookups(sentinel.filePath)).toBe(1);
      store.state = choice("disabled");
      await expect(host.read(rules.path)).resolves.toStrictEqual(blocked);
      store.state = choice("enabled");
      await expect(host.read(rules.path)).resolves.toBeUndefined();
      expect(store.reads - before).toBe(3);
      expect(inventoryLookups(sentinel.filePath)).toBe(1);

      const newSkill = writeSkill(join(w.cwd, ".claude/skills/new-skill/SKILL.md"));
      const nextSentinel = writeSkill(join(w.cwd, "next-sentinel/SKILL.md"));
      await expect(host.read(newSkill.filePath)).resolves.toBeUndefined();
      await expect(host.discover()).resolves.toStrictEqual({ skillPaths: [newSkill.filePath] });
      host.options.skills = [
        { ...newSkill, sourceInfo: { ...newSkill.sourceInfo, scope: "temporary" } },
        nextSentinel,
      ];
      host.prompt();
      locations.mockClear();
      await expect(host.read(newSkill.filePath)).resolves.toStrictEqual(
        refusal('skill "new-skill"'),
      );
      expect(inventoryLookups(nextSentinel.filePath)).toBe(1);
      expect(inventoryLookups(sentinel.filePath)).toBe(0);
      await expect(host.read(sentinel.filePath)).resolves.toBeUndefined();
      expect(inventoryLookups(nextSentinel.filePath)).toBe(1);
    },
  );
});
