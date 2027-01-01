import fs, { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { Result } from "effect";
import { describe, expect, test, vi } from "vitest";
import { disabledResourceMatcher } from "../guard.ts";
import { RepositoryLocator } from "../repository.ts";
import { resourcePathId } from "../resource-path.ts";
import { ResourcePolicy } from "../resources.ts";
import type { ToggleResource, ToggleValue } from "../resources.ts";
import { ToggleStateFile } from "../state.ts";
import {
  linkedWorktree,
  mainCheckout,
  patchEnvironment,
  separateGitDir,
  workspace,
  writeFile,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";

const instruction = (path: string): ToggleResource => ({
  id: resourcePathId(path, "/"),
  kind: "instruction",
  origin: "project",
  label: basename(path),
  description: "",
  editability: "editable",
});

const otherValue = (value: ToggleValue): ToggleValue =>
  value === "enabled" ? "disabled" : "enabled";

function destinationLabel(path: string, value: ToggleValue): string | undefined {
  return value === "disabled" ? path : undefined;
}

function reorder<T>(rows: ReadonlyArray<T>, reverse: boolean) {
  return reverse ? rows.toReversed() : rows;
}

function legacyBytes(version: number, rows: ReadonlyArray<readonly [string, ToggleValue]>) {
  return JSON.stringify(
    version === 6
      ? { version, overrides: Object.fromEntries(rows) }
      : {
          version,
          resources: Object.fromEntries(
            rows.map(([path, value]) => [path, { enabled: value === "enabled" }]),
          ),
        },
  );
}

function observeMarkerReads(scope: DisposableStack, marker: string, failure?: Error) {
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    if (args[0] === marker && failure !== undefined) {
      throw failure;
    }
    return read(...args);
  });
  scope.defer(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return spy;
}

describe("Repository identity and saved choices", () => {
  test("finds the nearest checkout and canonicalizes its linked and separate Git directories", () => {
    using w = workspace();
    const upper = mainCheckout(w.cwd);
    const main = join(w.cwd, "main");
    const common = mainCheckout(main);
    const linked = join(w.root, "worktree");
    const commonAlias = join(w.root, "common-alias");
    symlinkSync(common, commonAlias);
    linkedWorktree(linked, commonAlias);
    const separate = join(w.root, "separate");
    const separateDir = separateGitDir(separate, join(w.root, "private"));
    const separateAlias = join(w.root, "private-alias");
    symlinkSync(separateDir, separateAlias);
    writeFile(join(separate, ".git"), `gitdir: ${separateAlias}\n`);
    const locator = new RepositoryLocator();
    const dir = join(main, "nested");
    const file = writeFile(join(dir, "AGENTS.md"), "main");
    expect(locator.locate(main)).toStrictEqual({ repository: upper, path: "main", main: true });
    expect(locator.locate(file)).toStrictEqual({
      repository: common,
      path: "nested/AGENTS.md",
      main: true,
    });
    expect(locator.worktreeRoot(dir)).toBe(main);
    expect(locator.locate(join(w.cwd, "AGENTS.md"))).toStrictEqual({
      repository: upper,
      path: "AGENTS.md",
      main: true,
    });
    const linkFile = writeFile(join(linked, "nested", "AGENTS.md"), "linked");
    expect(locator.locate(linkFile)).toStrictEqual({
      repository: common,
      path: "nested/AGENTS.md",
      main: false,
    });
    expect(locator.worktreeRoot(dirname(linkFile))).toBe(linked);
    const separateFile = writeFile(join(separate, "nested", "AGENTS.md"), "separate");
    const expected = { repository: separateDir, path: "nested/AGENTS.md", main: true };
    expect(locator.locate(separateFile)).toStrictEqual(expected);
    writeFile(join(separateDir, "commondir"), " \n");
    expect(locator.locate(separateFile)).toStrictEqual(expected);
    expect(locator.worktreeRoot(dirname(separateFile))).toBe(separate);
  });

  test("shares one saved choice when the main checkout's Git directory is a symlink", () => {
    using w = workspace();
    const common = mainCheckout(join(w.root, "repository-data"));
    symlinkSync(common, join(w.cwd, ".git"));
    const linked = join(w.root, "linked");
    linkedWorktree(linked, common);
    const suffix = "nested/AGENTS.md";
    const mainFile = resourcePathId(writeFile(join(w.cwd, suffix), "main"), "/");
    const linkedFile = resourcePathId(writeFile(join(linked, suffix), "linked"), "/");
    const locator = new RepositoryLocator();
    expect(locator.locate(mainFile)).toStrictEqual({
      repository: common,
      path: suffix,
      main: true,
    });
    expect(locator.locate(linkedFile)).toStrictEqual({
      repository: common,
      path: suffix,
      main: false,
    });
    const store = new ToggleStateFile();
    Result.getOrThrow(store.set(mainFile, "disabled"));
    const snapshot = Result.getOrThrow(new ToggleStateFile().load());
    expect(snapshot).toStrictEqual({
      files: new Map(),
      repositories: new Map([[common, new Map([[suffix, "disabled"]])]]),
    });
    expect(new ResourcePolicy(snapshot).override(linkedFile)).toBe("disabled");
    Result.getOrThrow(store.set(linkedFile, "enabled"));
    const updated = Result.getOrThrow(new ToggleStateFile().load());
    expect(updated).toStrictEqual({
      files: new Map(),
      repositories: new Map([[common, new Map([[suffix, "enabled"]])]]),
    });
    expect(new ResourcePolicy(updated).override(mainFile)).toBe("enabled");
  });

  test("skips unusable markers and keeps the unresolved common path of a valid private Git directory", () => {
    using w = workspace();
    const upper = mainCheckout(w.cwd);
    const malformed = join(w.cwd, "malformed");
    writeFile(join(malformed, ".git"), "not a gitdir marker\n");
    const notDir = join(w.root, "not-dir");
    writeFile(join(notDir, ".git"), "gitdir: pointer\n");
    writeFile(join(notDir, "pointer"), "not a directory");
    const source = join(w.root, "old-link");
    const moved = join(w.root, "moved");
    const originalPrivate = linkedWorktree(source, upper);
    renameSync(source, moved);
    rmSync(originalPrivate, { recursive: true });
    const unresolved = join(w.root, "unresolved");
    const unresolvedPrivate = separateGitDir(unresolved, join(w.root, "private"));
    writeFile(join(unresolvedPrivate, "commondir"), "../missing-common\n");
    const locator = new RepositoryLocator();
    expect(locator.locate(join(malformed, "AGENTS.md"))).toStrictEqual({
      repository: upper,
      path: "malformed/AGENTS.md",
      main: true,
    });
    expect(locator.worktreeRoot(malformed)).toBe(w.cwd);
    expect(
      [w.root, notDir, moved].map((root) => locator.locate(join(root, "AGENTS.md"))),
    ).toStrictEqual([undefined, undefined, undefined]);
    expect(locator.locate(join(unresolved, "AGENTS.md"))).toStrictEqual({
      repository: join(w.root, "missing-common"),
      path: "AGENTS.md",
      main: false,
    });
  });

  test.each([
    ["relative pointer", "gitdir: ../répo data\n"],
    ["relative pointer and Windows line endings", "gitdir: ../répo data\r\n\r\n"],
    ["relative pointer and no line ending", "gitdir: ../répo data"],
  ])("resolves a Git marker with a %s", (_case, marker) => {
    using w = workspace();
    const repository = join(w.root, "répo data");
    mkdirSync(repository);
    writeFile(join(w.cwd, ".git"), marker);
    expect(new RepositoryLocator().locate(join(w.cwd, "AGENTS.md"))).toStrictEqual({
      repository,
      path: "AGENTS.md",
      main: true,
    });
  });

  test.each([
    "gitdir: \n",
    "gitdir:   \n",
    "gitdir:../private\n",
    "gitdir:\t../private\n",
    "gitdir: ../private \n",
    "gitdir: ../private\nignored\n",
    "gitdir:\n../private\n",
    "not-gitdir: ../private\n",
    "ignored text\ngitdir: ../private\n",
    "gitdir: ../private\0ignored\n",
  ])("does not adopt the repository from a malformed marker %j", (marker) => {
    using w = workspace();
    mkdirSync(join(w.root, "private"));
    writeFile(join(w.cwd, ".git"), marker);
    expect(new RepositoryLocator().worktreeRoot(w.cwd)).toBeUndefined();
  });

  test("does not attempt to read a socket as a Git pointer", async () => {
    using w = workspace();
    const marker = join(w.cwd, ".git");
    await using server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(marker, resolve);
    });
    using scope = new DisposableStack();
    const reads = observeMarkerReads(scope, marker);
    expect(new RepositoryLocator().worktreeRoot(w.cwd)).toBeUndefined();
    expect(reads).not.toHaveBeenCalledWith(marker, "utf8");
  });

  test("does not open a non-regular common-directory marker", async () => {
    using w = workspace();
    const gitDir = separateGitDir(w.cwd, join(w.root, "private"));
    const marker = join(gitDir, "commondir");
    await using server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(marker, resolve);
    });
    using scope = new DisposableStack();
    const reads = observeMarkerReads(scope, marker);
    expect(new RepositoryLocator().locate(join(w.cwd, "AGENTS.md"))).toStrictEqual({
      repository: gitDir,
      path: "AGENTS.md",
      main: true,
    });
    expect(reads).not.toHaveBeenCalledWith(marker, "utf8");
  });

  test("falls back to an enclosing repository when a regular marker becomes unreadable", () => {
    using w = workspace();
    mainCheckout(w.cwd);
    const nested = join(w.cwd, "nested");
    const marker = writeFile(join(nested, ".git"), "gitdir: ../.git\n");
    using scope = new DisposableStack();
    const reads = observeMarkerReads(
      scope,
      marker,
      Object.assign(new Error("read denied"), { code: "EACCES" }),
    );
    expect(new RepositoryLocator().worktreeRoot(nested)).toBe(w.cwd);
    expect(reads).toHaveBeenCalledWith(marker, "utf8");
  });

  test("skips dangling and cyclic Git marker symlinks without losing the nearest real root", () => {
    using w = workspace();
    mainCheckout(w.cwd);
    const dangling = join(w.cwd, "dangling");
    const loop = join(w.cwd, "loop");
    mkdirSync(dangling);
    mkdirSync(loop);
    symlinkSync("absent", join(dangling, ".git"));
    symlinkSync(".git", join(loop, ".git"));
    expect(new RepositoryLocator().worktreeRoot(dangling)).toBe(w.cwd);
    expect(new RepositoryLocator().worktreeRoot(loop)).toBe(w.cwd);
  });

  test.each([
    ["a before Z", false],
    ["Z before a", true],
  ] as const)("picks the locale-first linked choice with %s in legacy JSON", (_, reverse) => {
    using w = workspace();
    const common = mainCheckout(w.cwd);
    const a = join(w.root, "a");
    const z = join(w.root, "Z");
    linkedWorktree(a, common);
    linkedWorktree(z, common);
    const suffix = "AGENTS.md";
    const first = writeFile(join(a, suffix), "first");
    const second = writeFile(join(z, suffix), "second");
    const main = writeFile(join(w.cwd, suffix), "main");
    const rows = [
      [first, "disabled"],
      [second, "enabled"],
    ] as const;
    const original = legacyBytes(6, reorder(rows, reverse));
    const path = writeFile(join(w.agentDir, "pi-skills.json"), original);
    const loaded = Result.getOrThrow(new ToggleStateFile(path).load());
    expect(loaded).toStrictEqual({
      files: new Map(),
      repositories: new Map([[common, new Map([[suffix, "disabled"]])]]),
    });
    const policy = new ResourcePolicy(loaded);
    expect([main, first, second].map((file) => policy.value(instruction(file)))).toStrictEqual([
      "disabled",
      "disabled",
      "disabled",
    ]);
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  test.each([
    [4, "enabled", "disabled", false],
    [4, "disabled", "enabled", true],
    [5, "enabled", "disabled", true],
    [5, "disabled", "enabled", false],
    [6, "enabled", "disabled", false],
    [6, "disabled", "enabled", true],
  ] as const)(
    "migrates version %i with main %s and lexical link winner %s",
    (version, mainWins, childWins, reverse) => {
      using w = workspace();
      const main = join(w.root, "z-main");
      const child = join(w.root, "child");
      const second = join(w.root, "second");
      const common = separateGitDir(main, join(w.root, "shared.git"));
      linkedWorktree(child, common);
      linkedWorktree(second, common);
      const stale = join(w.root, "old");
      const moved = join(w.root, "moved");
      const stalePrivate = linkedWorktree(stale, common);
      renameSync(stale, moved);
      rmSync(stalePrivate, { recursive: true });
      const unrelated = join(w.root, "unrelated");
      const unrelatedCommon = mainCheckout(unrelated);
      const note = "AGENTS.md";
      const nested = "nested/AGENTS.md";
      const other = "other/AGENTS.md";
      const global = writeFile(join(w.agentDir, "skills", "global", "SKILL.md"), "global");
      const movedFile = writeFile(join(moved, note), "moved");
      const mainFile = writeFile(join(main, nested), "main");
      const childFile = writeFile(join(child, nested), "child");
      const secondFile = writeFile(join(second, nested), "second");
      const lexFirst = writeFile(join(child, other), "child");
      const lexSecond = writeFile(join(second, other), "second");
      const healthy = writeFile(join(second, note), "healthy");
      const unrelatedFile = writeFile(join(unrelated, note), "unrelated");
      const rows = [
        [lexSecond, otherValue(childWins)],
        [childFile, otherValue(mainWins)],
        [secondFile, otherValue(mainWins)],
        [movedFile, "disabled"],
        [mainFile, mainWins],
        [global, "enabled"],
        [lexFirst, childWins],
        [healthy, "enabled"],
        [unrelatedFile, "disabled"],
      ] as const;
      const original = legacyBytes(version, reorder(rows, reverse));
      const path = writeFile(join(w.agentDir, "pi-skills.json"), original);
      const store = new ToggleStateFile(path);
      const loaded = Result.getOrThrow(store.load());
      const files = new Map([
        [movedFile, "disabled"],
        [global, "enabled"],
      ]);
      const repositories = new Map([
        [
          common,
          new Map([
            [note, "enabled"],
            [nested, mainWins],
            [other, childWins],
          ]),
        ],
        [unrelatedCommon, new Map([[note, "disabled"]])],
      ]);
      expect(loaded).toStrictEqual({ files, repositories });
      expect(readFileSync(path, "utf8")).toBe(original);
      const policy = new ResourcePolicy(loaded);
      const matcher = disabledResourceMatcher([], loaded, new Set());
      for (const checkout of [main, child, second]) {
        const paths = [join(checkout, nested), join(checkout, other), join(checkout, note)];
        expect(paths.map((file) => policy.value(instruction(file)))).toStrictEqual([
          mainWins,
          childWins,
          "enabled",
        ]);
        expect(paths.map((file) => matcher.match(file))).toStrictEqual([
          destinationLabel(nested, mainWins),
          destinationLabel(other, childWins),
          undefined,
        ]);
      }
      expect(matcher.match(movedFile)).toBe(movedFile);
      const added = resourcePathId(writeFile(join(w.root, "new-toggle.md"), "new"), "/");
      Result.getOrThrow(store.set(added, "disabled"));
      expect(readFileSync(path, "utf8")).toContain('  "version": 7,\n');
      expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
        files: new Map([...files, [added, "disabled"]]),
        repositories,
      });
    },
  );

  test.each([
    ["child", "AGENTS.md", "sibling", "nested/AGENTS.md"],
    ["child", "nested/AGENTS.md", "sibling", "AGENTS.md"],
    ["sibling", "AGENTS.md", "child", "nested/AGENTS.md"],
    ["sibling", "nested/AGENTS.md", "child", "AGENTS.md"],
  ])(
    "shares %s's choice for %s, preserves it through a missing common directory and resets it from another link",
    async (writer, suffix, resetter, alternate) => {
      using w = workspace();
      const common = mainCheckout(w.cwd);
      const independent = join(w.root, "independent");
      const independentCommon = mainCheckout(independent);
      const author = join(w.root, writer);
      const reset = join(w.root, resetter);
      linkedWorktree(author, common);
      linkedWorktree(reset, common);
      mainCheckout(w.home);
      const agent = join(w.cwd, "agent");
      using scope = new DisposableStack();
      scope.use(patchEnvironment({ PI_CODING_AGENT_DIR: agent }));
      const global = writeFile(join(agent, "skills", "demo", "SKILL.md"), "agent skill");
      const lookalike = writeFile(
        join(reset, "agent", "skills", "demo", "SKILL.md"),
        "project skill",
      );
      const dotAgents = writeFile(
        join(w.home, ".agents", "skills", "demo", "SKILL.md"),
        "home skill",
      );
      const main = writeFile(join(w.cwd, suffix), "main");
      const writerFile = writeFile(join(author, suffix), "writer");
      const sibling = writeFile(join(reset, suffix), "sibling");
      const otherSuffix = writeFile(join(w.cwd, alternate), "other suffix");
      const independentFile = writeFile(join(independent, suffix), "independent");
      const path = writeFile(
        join(w.agentDir, "pi-skills.json"),
        legacyBytes(6, [
          [global, "disabled"],
          [dotAgents, "enabled"],
        ]),
      );
      const store = new ToggleStateFile(path);
      const globals = {
        files: new Map([
          [global, "disabled"],
          [dotAgents, "enabled"],
        ]),
        repositories: new Map(),
      };
      expect(Result.getOrThrow(store.load())).toStrictEqual(globals);
      const off = Result.getOrThrow(store.set(resourcePathId(writerFile, "/"), "disabled"));
      expect(off).toStrictEqual({
        ...globals,
        repositories: new Map([[common, new Map([[suffix, "disabled"]])]]),
      });
      const policy = new ResourcePolicy(off);
      expect(
        [main, sibling, otherSuffix, independentFile].map((file) =>
          policy.value(instruction(file)),
        ),
      ).toStrictEqual(["disabled", "disabled", "enabled", "enabled"]);
      expect(
        [global, dotAgents, lookalike].map((file) => policy.override(resourcePathId(file, "/"))),
      ).toStrictEqual(["disabled", "enabled", undefined]);
      const hosts = scope.use(fakeHosts());
      const host = hosts.create(w.cwd, { store });
      host.start();
      await expect(host.read(main)).resolves.toStrictEqual({
        block: true,
        reason: `/skills blocked access to ${suffix}. Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
      });
      await expect(host.read(otherSuffix)).resolves.toBeUndefined();
      await expect(host.read(independentFile)).resolves.toBeUndefined();
      const parked = join(w.root, "parked");
      renameSync(w.cwd, parked);
      try {
        Result.getOrThrow(store.set(resourcePathId(independentFile, "/"), "enabled"));
      } finally {
        renameSync(parked, w.cwd);
      }
      const unchanged = Result.getOrThrow(new ToggleStateFile(path).load());
      expect(unchanged).toStrictEqual({
        files: new Map([[dotAgents, "enabled"]]),
        repositories: new Map([
          [common, new Map([[suffix, "disabled"]])],
          [independentCommon, new Map([[suffix, "enabled"]])],
        ]),
      });
      const resetState = Result.getOrThrow(store.set(resourcePathId(sibling, "/"), "default"));
      const newPolicy = new ResourcePolicy(resetState);
      expect(
        [main, writerFile, sibling].map((file) => newPolicy.value(instruction(file))),
      ).toStrictEqual(["enabled", "enabled", "enabled"]);
      await expect(host.read(main)).resolves.toBeUndefined();
      Result.getOrThrow(store.set(resourcePathId(global, "/"), "enabled"));
      Result.getOrThrow(store.set(resourcePathId(dotAgents, "/"), "disabled"));
      const final = Result.getOrThrow(new ToggleStateFile(path).load());
      expect(final).toStrictEqual({
        files: new Map([
          [global, "enabled"],
          [dotAgents, "disabled"],
        ]),
        repositories: new Map([[independentCommon, new Map([[suffix, "enabled"]])]]),
      });
      const finalPolicy = new ResourcePolicy(final);
      expect(
        [global, dotAgents, lookalike].map((file) =>
          finalPolicy.override(resourcePathId(file, "/")),
        ),
      ).toStrictEqual(["enabled", "disabled", undefined]);
    },
  );

  test("caches missing and present worktree locations only for the lifetime of one policy", () => {
    using w = workspace();
    const project = join(w.root, "new-repo");
    const id = resourcePathId(writeFile(join(project, "AGENTS.md"), "note"), "/");
    const path = writeFile(
      join(w.agentDir, "pi-skills.json"),
      JSON.stringify({
        version: 7,
        files: {},
        repositories: { [join(project, ".git")]: { "AGENTS.md": "disabled" } },
      }),
    );
    const stored = Result.getOrThrow(new ToggleStateFile(path).load());
    using locate = vi.spyOn(RepositoryLocator.prototype, "locate");
    const old = new ResourcePolicy(stored);
    expect([old.override(id), old.override(id)]).toStrictEqual([undefined, undefined]);
    expect(locate.mock.calls).toStrictEqual([[id]]);
    mainCheckout(project);
    expect(old.override(id)).toBeUndefined();
    const fresh = new ResourcePolicy(stored);
    expect([fresh.override(id), fresh.override(id)]).toStrictEqual(["disabled", "disabled"]);
    expect(locate.mock.calls).toStrictEqual([[id], [id]]);
  });
});
