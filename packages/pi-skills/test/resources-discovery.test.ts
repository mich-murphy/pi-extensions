import fs, { renameSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join } from "node:path";
import {
  DefaultPackageManager,
  DefaultResourceLoader,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { discoverProjectSkillPaths } from "../project-skill-paths.ts";
import { linkedWorktree, mainCheckout, workspace, writeFile, writeSkill } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { skill } from "./support/inputs.ts";
import { scriptedSdk } from "./support/sdk.ts";
import { MemoryStore } from "./support/store.ts";

function at(root: string, directory: string, name: string) {
  return join(root, directory, "skills", name, "SKILL.md");
}

function observeFileReads(scope: DisposableStack) {
  const read = vi.spyOn(fs, "readFileSync");
  scope.defer(() => {
    read.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return read;
}

function linkAfterNativeResolution(target: string, alias: string, parked: string) {
  const spy = vi.spyOn(DefaultPackageManager.prototype, "resolve");
  return spy.mockImplementationOnce(async function (this: DefaultPackageManager, ...args) {
    spy.mockRestore();
    const result = await this.resolve(...args);
    renameSync(alias, parked);
    symlinkSync(target, alias);
    return result;
  });
}

function inventory(skills: ReadonlyArray<Skill>) {
  return skills.map(({ name, filePath }) => [name, filePath]);
}

async function piSkillInventory(
  cwd: string,
  agentDir: string,
  paths: ReadonlyArray<string> = [],
  explicit: Array<string> = [],
) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
    noExtensions: true,
    noThemes: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalSkillPaths: explicit,
  });
  await loader.reload();
  loader.extendResources({
    skillPaths: paths.map((path) => ({
      path,
      metadata: {
        source: "resources-fixture",
        scope: "temporary",
        origin: "top-level",
      },
    })),
  });
  const { skills, diagnostics } = loader.getSkills();
  expect(diagnostics).toStrictEqual([]);
  return inventory(skills);
}

function mirror(path: string, valid: boolean) {
  writeSkill(path, { description: valid ? "A valid mirror" : "x".repeat(1025) });
}

type Reservation = "none" | "native" | "excluded" | "explicit";

function reserveMirror(mode: Reservation, cwd: string, native: string, explicit: string) {
  const names = new Set<string>();
  const additional: Array<string> = [];
  if (mode === "native" || mode === "excluded") {
    writeSkill(native);
  }
  if (mode === "excluded") {
    writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ skills: [`-${native}`] }));
  }
  if (mode === "explicit") {
    writeSkill(explicit);
    names.add("mirror");
    additional.push(explicit);
  }
  return { names, explicit: additional };
}

function skillCommand(
  item: Skill,
  source: "skill" | "extension" = "skill",
  name = `skill:${item.name}`,
) {
  return { name, source, description: item.description, sourceInfo: item.sourceInfo };
}

describe("Supplemental skill discovery", () => {
  test("walks each directory outward in harness order without resubmitting Pi's native roots", async () => {
    using w = workspace();
    const root = w.cwd;
    const apps = join(root, "apps");
    const cwd = join(apps, "web");
    mainCheckout(root);
    const ancestor = at(root, ".pi", "ancestor");
    const claude = at(root, ".claude", "claude");
    const codex = at(root, ".codex", "codex");
    for (const path of [
      at(cwd, ".pi", "local"),
      at(root, ".agents", "shared"),
      at(w.agentDir, ".", "user-pi"),
      at(w.home, ".agents", "user-agents"),
      ancestor,
      claude,
      codex,
    ]) {
      writeSkill(path);
    }
    await expect(discoverProjectSkillPaths(cwd)).resolves.toStrictEqual([ancestor, claude, codex]);
    const webClaude = at(cwd, ".claude", "web-claude");
    const webCodex = at(cwd, ".codex", "web-codex");
    const appsPi = at(apps, ".pi", "apps-pi");
    const appsClaude = at(apps, ".claude", "apps-claude");
    const appsCodex = at(apps, ".codex", "apps-codex");
    for (const path of [appsCodex, webCodex, appsPi, webClaude, appsClaude]) {
      writeSkill(path);
    }
    await expect(discoverProjectSkillPaths(cwd)).resolves.toStrictEqual([
      webClaude,
      webCodex,
      appsPi,
      appsClaude,
      appsCodex,
      ancestor,
      claude,
      codex,
    ]);
    linkedWorktree(apps, mainCheckout(join(w.root, "main")));
    await expect(discoverProjectSkillPaths(cwd)).resolves.toStrictEqual([
      webClaude,
      webCodex,
      appsPi,
      appsClaude,
      appsCodex,
    ]);
  });

  test("returns no paths when the session has no supplemental skill roots", async () => {
    using w = workspace();
    writeSkill(at(w.cwd, ".pi", "local"));
    writeSkill(at(w.root, ".codex", "parent"));
    using resolve = vi.spyOn(DefaultPackageManager.prototype, "resolve");
    using hosts = fakeHosts();
    await expect(hosts.create(w.cwd).boot()).resolves.toBeUndefined();
    expect(resolve).not.toHaveBeenCalled();
  });

  test.each([
    ["outside a repository", () => undefined],
    ["below a repository root", mainCheckout],
  ])("checks only absolute supplemental paths %s", async (_case, prepare) => {
    using w = workspace();
    prepare(w.cwd);
    using scope = new DisposableStack();
    const probes = vi.spyOn(fs, "existsSync");
    scope.defer(() => {
      probes.mockRestore();
      syncBuiltinESMExports();
    });
    syncBuiltinESMExports();
    await expect(discoverProjectSkillPaths(join(w.cwd, "web"))).resolves.toStrictEqual([]);
    expect(probes).toHaveBeenCalled();
    for (const [path] of probes.mock.calls) {
      expect(isAbsolute(String(path))).toBe(true);
    }
  });

  test.each(["gitdir:   \n", "gitdir: ./pruned\n", "nothing here\n"])(
    "stops at the nearest .git marker, as Pi does, when it holds %j",
    async (marker) => {
      using w = workspace();
      mainCheckout(w.cwd);
      const checkout = join(w.cwd, "nested");
      const cwd = join(checkout, "web");
      const local = writeSkill(at(cwd, ".claude", "local"));
      const atMarker = writeSkill(at(checkout, ".codex", "at-marker"));
      writeFile(join(checkout, ".git"), marker);
      writeSkill(at(w.cwd, ".codex", "outer"));
      await expect(discoverProjectSkillPaths(cwd)).resolves.toStrictEqual([
        local.filePath,
        atMarker.filePath,
      ]);
    },
  );

  test("does not contribute skills outside the named search roots or through broken links", async () => {
    using w = workspace();
    const cwd = join(w.cwd, "web");
    mainCheckout(w.cwd);
    writeSkill(join(w.cwd, ".pi/other/pi-decoy/SKILL.md"));
    writeSkill(join(cwd, ".claude/private/claude-decoy/SKILL.md"));
    writeSkill(join(cwd, ".codex/private/codex-decoy/SKILL.md"));
    const inside = writeSkill(at(cwd, ".claude", "inside"));
    symlinkSync("../../../../not-installed", join(cwd, ".claude/skills/broken"));
    await expect(discoverProjectSkillPaths(cwd)).resolves.toStrictEqual([inside.filePath]);
  });

  test.each([
    [true, true, "none", ["near", "unrelated"], ["near", "unrelated"]],
    [true, false, "none", ["near", "unrelated"], ["near", "unrelated"]],
    [false, true, "none", ["far", "unrelated"], ["far", "unrelated"]],
    [false, false, "none", ["unrelated"], ["unrelated"]],
    [true, true, "native", ["unrelated"], ["native", "unrelated"]],
    [true, false, "native", ["unrelated"], ["native", "unrelated"]],
    [false, true, "native", ["unrelated"], ["native", "unrelated"]],
    [false, false, "native", ["unrelated"], ["native", "unrelated"]],
    [true, true, "excluded", ["unrelated"], ["unrelated"]],
    [true, false, "excluded", ["unrelated"], ["unrelated"]],
    [false, true, "excluded", ["unrelated"], ["unrelated"]],
    [false, false, "excluded", ["unrelated"], ["unrelated"]],
    [true, true, "explicit", ["unrelated"], ["explicit", "unrelated"]],
    [true, false, "explicit", ["unrelated"], ["explicit", "unrelated"]],
    [false, true, "explicit", ["unrelated"], ["explicit", "unrelated"]],
    [false, false, "explicit", ["unrelated"], ["explicit", "unrelated"]],
  ] as const)(
    "chooses valid mirrors without Pi diagnostics (near valid: %s, far valid: %s, reservation: %s)",
    async (nearValid, farValid, mode, contributed, installed) => {
      using w = workspace();
      const cwd = join(w.cwd, "web");
      mainCheckout(w.cwd);
      const paths = {
        near: at(cwd, ".claude", "mirror"),
        far: at(w.cwd, ".codex", "mirror"),
        native: at(cwd, ".pi", "mirror"),
        explicit: join(w.root, "explicit", "mirror", "SKILL.md"),
        unrelated: at(w.cwd, ".codex", "unrelated"),
      };
      mirror(paths.near, nearValid);
      mirror(paths.far, farValid);
      writeSkill(paths.unrelated);
      const reserved = reserveMirror(mode, cwd, paths.native, paths.explicit);
      const actual = await discoverProjectSkillPaths(cwd, w.agentDir, reserved.names);
      expect(new Set(actual)).toStrictEqual(new Set(contributed.map((key) => paths[key])));
      expect(actual).toHaveLength(contributed.length);
      const names = {
        near: "mirror",
        far: "mirror",
        native: "mirror",
        explicit: "mirror",
        unrelated: "unrelated",
      };
      await expect(
        piSkillInventory(cwd, w.agentDir, actual, reserved.explicit),
      ).resolves.toStrictEqual(installed.map((key) => [names[key], paths[key]]));
    },
  );

  test("uses the same-directory Codex mirror when the Claude description is 1025 characters", async () => {
    using w = workspace();
    const claude = at(w.cwd, ".claude", "mirror");
    const codex = at(w.cwd, ".codex", "mirror");
    mirror(claude, false);
    mirror(codex, true);
    const fallback = await discoverProjectSkillPaths(w.cwd);
    expect(fallback).toStrictEqual([codex]);
    await expect(piSkillInventory(w.cwd, w.agentDir, fallback)).resolves.toStrictEqual([
      ["mirror", codex],
    ]);
    mirror(claude, true);
    await expect(discoverProjectSkillPaths(w.cwd)).resolves.toStrictEqual([claude]);
  });

  test("omits malformed frontmatter without poisoning the valid same-name mirror or producing a Pi warning", async () => {
    using w = workspace();
    writeFile(at(w.cwd, ".claude", "shared"), "---\nname: [\n---\n");
    const valid = at(w.cwd, ".codex", "shared");
    await expect(discoverProjectSkillPaths(w.cwd)).resolves.toStrictEqual([]);
    writeSkill(valid);
    const paths = await discoverProjectSkillPaths(w.cwd);
    expect(paths).toStrictEqual([valid]);
    await expect(piSkillInventory(w.cwd, w.agentDir, paths)).resolves.toStrictEqual([
      ["shared", valid],
    ]);
  });

  test("reads default skills only for native reservations, not for the supplemental catalog", async () => {
    using w = workspace();
    const native = writeSkill(at(w.agentDir, ".", "native"));
    const extra = writeSkill(at(w.cwd, ".claude", "extra"));
    using scope = new DisposableStack();
    const reads = observeFileReads(scope);
    await expect(discoverProjectSkillPaths(w.cwd)).resolves.toStrictEqual([extra.filePath]);
    expect(reads.mock.calls.filter(([path]) => path === native.filePath)).toHaveLength(1);
  });

  test("reserves both the native winner and the excluded native name without loading the excluded skill", async () => {
    using w = workspace();
    const cwd = join(w.cwd, "web");
    mainCheckout(w.cwd);
    const shared = at(cwd, ".pi", "shared");
    const excluded = at(w.cwd, ".agents", "excluded-native");
    const extra = at(w.cwd, ".codex", "extra");
    for (const path of [
      shared,
      excluded,
      at(w.cwd, ".claude", "shared"),
      at(w.cwd, ".claude", "excluded-native"),
      extra,
    ]) {
      writeSkill(path);
    }
    writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ skills: [`-${excluded}`] }));
    const paths = await discoverProjectSkillPaths(cwd);
    expect(paths).toStrictEqual([extra]);
    await expect(piSkillInventory(cwd, w.agentDir, paths)).resolves.toStrictEqual([
      ["shared", shared],
      ["extra", extra],
    ]);
  });

  test("reserves separate fallback names when enabled and excluded paths refer to the same file", async () => {
    using w = workspace();
    const native = at(w.cwd, ".pi", "native");
    const excluded = at(w.cwd, ".pi", "excluded");
    const paths = [at(w.cwd, ".claude", "native"), at(w.cwd, ".claude", "excluded")];
    writeFile(native, "---\ndescription: Native skill without explicit name\n---\n");
    writeSkill(excluded);
    for (const path of paths) {
      writeSkill(path);
    }
    writeFile(join(w.cwd, ".pi/settings.json"), JSON.stringify({ skills: [`-${excluded}`] }));
    using scope = new DisposableStack();
    scope.use(
      linkAfterNativeResolution(
        "native",
        join(w.cwd, ".pi/skills/excluded"),
        join(w.root, "parked"),
      ),
    );
    await expect(discoverProjectSkillPaths(w.cwd)).resolves.toStrictEqual([]);
  });

  test("allows a mirror when a configured native path is removed during discovery", async () => {
    using w = workspace();
    const native = writeSkill(at(w.cwd, ".pi", "native"));
    writeSkill(at(w.cwd, ".claude", "mirror"), { name: "excluded" });
    const excluded = writeSkill(join(w.cwd, "separate", "excluded", "SKILL.md"));
    const create = SettingsManager.create.bind(SettingsManager);
    using settings = vi.spyOn(SettingsManager, "create").mockImplementationOnce((...args) => {
      const initial = create(...args);
      writeFile(join(w.cwd, ".pi/settings.json"), JSON.stringify({ skills: [] }));
      return initial;
    });
    writeFile(
      join(w.cwd, ".pi/settings.json"),
      JSON.stringify({ skills: [native.filePath, excluded.filePath] }),
    );
    await expect(discoverProjectSkillPaths(w.cwd)).resolves.toStrictEqual([
      join(w.cwd, ".claude/skills/mirror/SKILL.md"),
    ]);
    expect(settings).toHaveBeenCalledOnce();
  });

  test("leaves global, configured and ancestor native winners with Pi", async () => {
    using w = workspace();
    const cwd = join(w.cwd, "web");
    mainCheckout(w.cwd);
    const global = at(w.agentDir, ".", "global");
    const configured = join(cwd, "configured/SKILL.md");
    const ancestor = at(w.cwd, ".agents", "ancestor");
    for (const path of [
      global,
      configured,
      ancestor,
      at(w.cwd, ".claude", "global"),
      at(w.cwd, ".claude", "configured"),
      at(w.cwd, ".claude", "ancestor"),
    ]) {
      writeSkill(path);
    }
    writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ skills: [configured] }));
    const paths = await discoverProjectSkillPaths(cwd);
    expect(paths).toStrictEqual([]);
    expect(new Set(await piSkillInventory(cwd, w.agentDir, paths))).toStrictEqual(
      new Set([
        ["global", global],
        ["configured", configured],
        ["ancestor", ancestor],
      ]),
    );
  });

  test("ignores non-skill commands and its own previously loaded contribution when reserving skill names", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const winner = writeSkill(join(w.root, "explicit/winner/SKILL.md"), { name: "cli-collision" });
    writeSkill(at(w.cwd, ".claude", "duplicate"), { name: "cli-collision" });
    const extra = writeSkill(at(w.cwd, ".claude", "extra"));
    const available = writeSkill(at(w.cwd, ".codex", "fallow"));
    const foreign = skill(join(w.cwd, "foreign/extra/SKILL.md"));
    host.loadedCommands = [
      skillCommand(winner),
      skillCommand(foreign, "extension"),
      skillCommand(foreign, "skill", "otherextra"),
      skillCommand(foreign, "extension", "skill:fallow"),
    ];
    const first = await host.boot();
    expect(first).toStrictEqual({ skillPaths: [extra.filePath, available.filePath] });
    host.loadedCommands.push(
      skillCommand({
        ...extra,
        sourceInfo: { ...extra.sourceInfo, path: ".claude/skills/extra/../extra/SKILL.md" },
      }),
    );
    const repeated = await host.discover("reload");
    expect(repeated).toStrictEqual({ skillPaths: [extra.filePath, available.filePath] });
    await expect(
      piSkillInventory(w.cwd, w.agentDir, repeated?.skillPaths, [winner.filePath]),
    ).resolves.toStrictEqual([
      ["cli-collision", winner.filePath],
      ["extra", extra.filePath],
      ["fallow", available.filePath],
    ]);
  });

  test("Pi exposes skill inventory to extensions even with skill commands disabled", async () => {
    using w = workspace();
    const native = writeSkill(at(w.cwd, ".pi", "native-skill"));
    const explicit = writeSkill(join(w.root, "explicit/winner/SKILL.md"), {
      name: "cli-collision",
    });
    writeSkill(at(w.cwd, ".claude", "duplicate"), { name: "cli-collision" });
    const extra = writeSkill(at(w.cwd, ".claude", "extra"));
    const commands: Array<Array<readonly [string, string]>> = [];
    const capture = (pi: ExtensionAPI) => {
      pi.on("resources_discover", () => {
        commands.push(
          pi
            .getCommands()
            .filter(({ source }) => source === "skill")
            .map(({ name, sourceInfo }) => [name, sourceInfo.path]),
        );
      });
    };
    await using sdk = await scriptedSdk(w, {
      settings: { enableSkillCommands: false },
      loader: { additionalSkillPaths: [explicit.filePath] },
      beforeSkills: [{ factory: capture, name: "resources-command-capture" }],
    });
    expect(commands).toStrictEqual([
      [
        ["skill:native-skill", native.filePath],
        ["skill:cli-collision", explicit.filePath],
      ],
    ]);
    const { skills, diagnostics } = sdk.runtime.services.resourceLoader.getSkills();
    expect(diagnostics).toStrictEqual([]);
    expect(inventory(skills)).toStrictEqual([
      ["native-skill", native.filePath],
      ["cli-collision", explicit.filePath],
      ["extra", extra.filePath],
    ]);
    expect(sdk.errors).toStrictEqual([]);
    expect(sdk.requests).toStrictEqual([]);
  });
});

function checkoutFor(root: string, nested: boolean) {
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  if (nested) {
    mainCheckout(outer);
    mainCheckout(inner);
    writeSkill(at(outer, ".codex", "above-boundary"));
  }
  return [inner, join(inner, "apps"), join(inner, "apps", "web")] as const;
}

const trustedFirst = [true, false, true] as const;
const untrustedFirst = [false, true, false] as const;

describe("Discovery trust", () => {
  test("replaces owned paths on a second trusted discovery and leaves still-loaded foreign temporaries alone", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    const retiredPath = at(w.cwd, ".claude", "retired");
    const retired = writeSkill(retiredPath, {
      sourceInfo: { source: "pi-skills", scope: "temporary" },
    });
    await expect(host.boot()).resolves.toStrictEqual({ skillPaths: [retiredPath] });
    host.options.skills = [retired];
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expect(host.read(retiredPath)).resolves.toStrictEqual({
      block: true,
      reason:
        '/skills blocked access to skill "retired". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
    });

    writeSkill(at(w.cwd, ".pi", "retired"));
    const currentPath = at(w.cwd, ".codex", "current");
    const current = writeSkill(currentPath, {
      description: "Current supplement",
      sourceInfo: { source: "pi-skills", scope: "temporary" },
    });
    await expect(host.discover("reload")).resolves.toStrictEqual({ skillPaths: [currentPath] });
    const foreign = skill(retiredPath, {
      sourceInfo: { source: "other-extension", scope: "temporary" },
    });
    host.options.skills = [foreign, current];
    const prompt = host.prompt();
    expect(prompt.options.skills).toStrictEqual([foreign]);
    expect(prompt.result).toBeUndefined();
    await expect(host.read(retiredPath)).resolves.toBeUndefined();
    await expect(host.read(currentPath)).resolves.toStrictEqual({
      block: true,
      reason:
        '/skills blocked access to skill "current". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
    });

    const { menu, finished } = await host.command();
    try {
      expect(menu).toBeDefined();
      menu?.press("\u001b[B", "\u001b[B", "\u001b[B", "\r");
      const lines = menu?.lines().map((line) => line.trim().replaceAll(/ +/gu, " "));
      expect(lines).toContain("Project skills · per path");
      expect(lines?.filter((line) => / (?:On|Off)(?: |$)/u.test(line))).toStrictEqual([
        "→ current Off “Current supplement”",
      ]);
    } finally {
      menu?.press("\u001b", "\u001b");
      await finished;
    }
    expect(store.writes).toStrictEqual([]);
  });

  test.each([
    [true, 0, trustedFirst, [0], [1, 1, 2]],
    [true, 1, trustedFirst, [1, 0], [1, 1, 2]],
    [true, 2, trustedFirst, [2, 1, 0], [1, 1, 2]],
    [false, 0, trustedFirst, [0], [1, 1, 2]],
    [false, 1, trustedFirst, [1], [1, 1, 2]],
    [false, 2, trustedFirst, [2], [1, 1, 2]],
    [true, 0, untrustedFirst, [0], [0, 1, 1]],
    [true, 1, untrustedFirst, [1, 0], [0, 1, 1]],
    [true, 2, untrustedFirst, [2, 1, 0], [0, 1, 1]],
    [false, 0, untrustedFirst, [0], [0, 1, 1]],
    [false, 1, untrustedFirst, [1], [0, 1, 1]],
    [false, 2, untrustedFirst, [2], [0, 1, 1]],
  ] as const)(
    "contributes and resolves only while trusted, and its missing-package callback returns skip when called by the test (nested: %s, depth: %s, trust order: %j)",
    async (nested, depth, trustOrder, winners, resolutionCounts) => {
      using w = workspace();
      using hosts = fakeHosts();
      const dirs = checkoutFor(w.cwd, nested);
      const cwd = dirs[depth];
      const missing = join(w.root, "missing-local-package");
      const items = dirs.map((dir, i) =>
        writeSkill(at(dir, ".codex", `depth-${i}`), { sourceInfo: { scope: "temporary" } }),
      );
      writeFile(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [missing] }));
      const store = new MemoryStore();
      const host = hosts.create(cwd, { store });
      host.start();
      host.options.skills = items;
      const paths = winners.map((i) => join(dirs[i], `.codex/skills/depth-${i}/SKILL.md`));
      const managed: ReadonlyArray<number> = winners;
      const unmanaged = items.filter((_item, i) => !managed.includes(i));
      const expectations = {
        true: { discovery: { skillPaths: paths }, visible: unmanaged },
        false: { discovery: undefined, visible: items },
      };
      const resolve = vi.spyOn(DefaultPackageManager.prototype, "resolve");
      try {
        for (const i of [0, 1, 2] as const) {
          const trusted = trustOrder[i];
          const expected = expectations[`${trusted}`];
          host.trusted = trusted;
          await expect(host.discover()).resolves.toStrictEqual(expected.discovery);
          expect(resolve).toHaveBeenCalledTimes(resolutionCounts[i]);
          const { options, result } = host.prompt();
          expect(options.skills).toStrictEqual(expected.visible);
          expect(result).toBeUndefined();
        }
        await expect(
          Promise.all(resolve.mock.calls.map(async ([onMissing]) => onMissing?.(missing))),
        ).resolves.toStrictEqual(Array.from({ length: resolutionCounts[2] }, () => "skip"));
        expect(store.writes).toStrictEqual([]);
        expect(host.execCalls).toStrictEqual([]);
        expect(host.notices).toStrictEqual([]);
      } finally {
        resolve.mockRestore();
      }
    },
  );
});
