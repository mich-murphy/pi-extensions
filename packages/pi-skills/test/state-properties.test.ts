import assert from "node:assert/strict";
import fs, {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  composite,
  integers,
  none,
  oneOf,
  recursive,
  sampledFrom,
  text,
  tuples,
} from "@hegeldev/hegel/generators";
import type { PrintableGenerator, RecursiveOptions } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { disabledResourceMatcher } from "../guard";
import { resourcePathId } from "../resource-path";
import type { ResourcePath } from "../resource-path";
import { ResourcePolicy } from "../resources";
import type { ToggleOverrides, ToggleResource, ToggleValue } from "../resources";
import { ToggleStateFile } from "../state";
import type { ToggleStateResult } from "../state";
import { assertProperty } from "./hegel-property";
import { fixtureResource, withPolicyDirectory } from "./policy-property-fixture";
import { fixtureFile, realWorktrees } from "./state-repository-fixture";
import { timeoutOverTenfold } from "./test-timeouts";

const ERROR_TAGS = new Set([
  "ToggleStateUnavailable",
  "ToggleStateInvalidJson",
  "ToggleStateTooNew",
  "ToggleStateMalformed",
]);

const KEYS = ["__proto__", "version", "files", "repositories", "overrides", "resources", "enabled"];

const PATHS = [
  "/a/b",
  "/a/b/",
  "/a//b",
  "/",
  "/a/../b",
  "rel",
  "",
  "/__proto__",
  "__proto__",
  "/a\0b",
];

const RELATIVE = [
  "x/SKILL.md",
  "x/",
  "../x",
  "/abs",
  "./x",
  "a/./b",
  "..",
  ".",
  "",
  "a\0b",
  "__proto__",
];

const VERSIONS = [-1, 0, 3, 4, 5, 6, 7, 8, 1.5, 7.5, "7", null, true];
const TOGGLES = ["enabled", "disabled", "default", "", 1];

const pairs = (key: PrintableGenerator<string>, value: PrintableGenerator<unknown>) =>
  composite((tc) => Object.fromEntries(tc.draw(arrays(tuples(key, value), { maxSize: 4 }))));

const jsonWith = (options: RecursiveOptions): PrintableGenerator<unknown> =>
  recursive<unknown>(
    oneOf<unknown>(
      none(),
      booleans(),
      integers(),
      text({ maxSize: 8 }),
      sampledFrom(KEYS),
      sampledFrom(PATHS),
    ),
    (children) =>
      oneOf<unknown>(
        arrays(children, { maxSize: 4 }),
        pairs(oneOf(sampledFrom(KEYS), sampledFrom(PATHS), text({ maxSize: 4 })), children),
      ),
    options,
  );

const json = jsonWith({});
const entryJson = jsonWith({ maxLeaves: 8 });

const toggleish = oneOf<unknown>(
  sampledFrom(TOGGLES),
  entryJson,
  pairs(sampledFrom(KEYS), entryJson),
);

const fileish = oneOf<unknown>(entryJson, pairs(sampledFrom(PATHS), toggleish));

const repositoryish = oneOf<unknown>(
  entryJson,
  pairs(sampledFrom(PATHS), pairs(sampledFrom(RELATIVE), toggleish)),
);

const documentLike = composite((tc) => ({
  version: tc.draw(sampledFrom<unknown>(VERSIONS)),
  files: tc.draw(fileish),
  repositories: tc.draw(repositoryish),
  overrides: tc.draw(fileish),
  resources: tc.draw(fileish),
}));

const toggleValue = sampledFrom<unknown>(TOGGLES);

const policyDocument = composite((tc) => ({
  version: 7,
  files: tc.draw(pairs(sampledFrom(PATHS), toggleValue)),
  repositories: tc.draw(pairs(sampledFrom(PATHS), pairs(sampledFrom(RELATIVE), toggleValue))),
}));

const entryToggle = sampledFrom<unknown>(["enabled", "disabled"]);
const repositoryKey = sampledFrom(["x/SKILL.md", "x/", "./x", "a/./b", "a//b", "__proto__"]);

const wellFormedPolicy = composite((tc) => ({
  version: 7,
  files: tc.draw(pairs(sampledFrom(["/a/b", "/c"]), entryToggle)),
  repositories: tc.draw(pairs(sampledFrom(["/a/b", "/r"]), pairs(repositoryKey, entryToggle))),
}));

const document = oneOf<unknown>(json, documentLike, policyDocument, wellFormedPolicy);

const stats = { ok: 0, err: 0 };

function isToggleValue(value: string): boolean {
  return value === "enabled" || value === "disabled";
}

function inTemporaryDirectory(run: (directory: string) => void): void {
  const directory = mkdtempSync(join(tmpdir(), "pi-skills-props-"));

  try {
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function assertWellFormed(result: ToggleStateResult): void {
  if (Result.isFailure(result)) {
    stats.err += 1;
    assert.ok(ERROR_TAGS.has(result.failure._tag), result.failure._tag);

    return;
  }

  stats.ok += 1;

  for (const [path, value] of result.success.files) {
    assertAbsoluteNormalized(path);
    assert.ok(!path.includes("\0"), path);
    assert.ok(isToggleValue(value), value);
  }

  for (const [repository, entries] of result.success.repositories) {
    assertAbsoluteNormalized(repository);

    for (const [path, value] of entries) {
      assertRelativeEntry(path);
      assert.ok(isToggleValue(value), value);
    }
  }
}

function assertAbsoluteNormalized(path: string): void {
  assert.ok(isAbsolute(path) && resolve(path) === path, path);
}

function assertRelativeEntry(path: string): void {
  assert.ok(path !== "" && path !== "." && path !== ".." && !path.startsWith("../"), path);
  assert.ok(!isAbsolute(path) && !path.includes("\0") && normalize(path) === path, path);
}

function assertBothOutcomes(): void {
  assert.ok(stats.ok > 0 && stats.err > 0, JSON.stringify(stats));
}

type Loader = (content: string) => ToggleStateResult;

function withLoader(run: (load: Loader) => void): void {
  inTemporaryDirectory((directory) => {
    const path = join(directory, "state.json");
    run((content) => {
      writeFileSync(path, content);

      return new ToggleStateFile(path).load();
    });
  });
}

type Action = "enabled" | "disabled" | "default" | "toggle-file" | "probe";

const ACTIONS: ReadonlyArray<Action> = ["enabled", "disabled", "default", "toggle-file", "probe"];
const SLOTS = 4;

type Fixture = {
  readonly statePath: string;
  readonly store: ToggleStateFile;
  readonly paths: ReadonlyArray<ResourcePath>;
  readonly repository: string;
  readonly root: string;
  readonly model: Map<ResourcePath, ToggleValue>;
};

function snapshot(statePath: string): string | undefined {
  return existsSync(statePath) ? readFileSync(statePath, "utf8") : undefined;
}

function inRepository(fixture: Fixture, path: string): boolean {
  return path.startsWith(`${fixture.root}/`);
}

function assertLoads(fixture: Fixture, model: ReadonlyMap<ResourcePath, ToggleValue>): void {
  const files = new Map([...model].filter(([path]) => !inRepository(fixture, path)));

  const entries = new Map(
    [...model].flatMap<[string, ToggleValue]>(([path, value]) =>
      inRepository(fixture, path) ? [[relative(fixture.root, path), value]] : [],
    ),
  );

  const repositories = entries.size === 0 ? new Map() : new Map([[fixture.repository, entries]]);

  for (const store of [fixture.store, new ToggleStateFile(fixture.statePath)]) {
    const loaded = store.load();
    assert.ok(Result.isSuccess(loaded));
    assert.deepEqual(loaded.success.files, files);
    assert.deepEqual(loaded.success.repositories, repositories);
  }
}

function prune(fixture: Fixture): void {
  for (const path of fixture.model.keys()) {
    if (!inRepository(fixture, path) && !existsSync(path)) {
      fixture.model.delete(path);
    }
  }
}

function applySet(fixture: Fixture, path: ResourcePath, value: ToggleValue | "default"): void {
  prune(fixture);

  if (value === "default") {
    fixture.model.delete(path);
  } else {
    fixture.model.set(path, value);
  }

  const result = fixture.store.set(path, value);
  assert.ok(Result.isSuccess(result));
  assertLoads(fixture, fixture.model);
}

function probe(fixture: Fixture, path: ResourcePath): void {
  const stale = [...fixture.model.keys()].some(
    (key) => !inRepository(fixture, key) && !existsSync(key),
  );

  if (fixture.model.has(path) || stale) {
    return;
  }

  const before = snapshot(fixture.statePath);
  assert.ok(Result.isSuccess(fixture.store.set(path, "enabled")));
  assertLoads(fixture, new Map([...fixture.model, [path, "enabled"]]));
  assert.ok(Result.isSuccess(fixture.store.set(path, "default")));
  assertLoads(fixture, fixture.model);
  const after = snapshot(fixture.statePath);

  if (before === undefined) {
    assert.deepEqual(JSON.parse(after ?? ""), { version: 7, files: {}, repositories: {} });
  } else {
    assert.equal(after, before);
  }
}

type Workspace = {
  readonly statePath: string;
  readonly root: string;
  readonly paths: ReadonlyArray<ResourcePath>;
};

function withWorkspace(run: (workspace: Workspace) => void): void {
  inTemporaryDirectory((directory) => {
    const root = join(directory, "checkout");
    mkdirSync(join(root, ".git"), { recursive: true });

    const paths = Array.from({ length: SLOTS }, (_, index) => {
      const file = join(index < 2 ? directory : root, `r${index}`, "SKILL.md");
      mkdirSync(dirname(file), { recursive: true });

      return resourcePathId(file, directory);
    });

    run({ statePath: join(directory, "state", "pi-skills.json"), root, paths });
  });
}

function resetWorkspace(workspace: Workspace): void {
  rmSync(workspace.statePath, { force: true });

  for (const [index, path] of workspace.paths.entries()) {
    writeFileSync(path, `r${index}`);
  }
}

function assertSequence(
  workspace: Workspace,
  steps: ReadonlyArray<readonly [number, Action]>,
): void {
  resetWorkspace(workspace);
  const { statePath, root, paths } = workspace;

  const fixture: Fixture = {
    statePath,
    store: new ToggleStateFile(statePath),
    paths,
    repository: realpathSync(join(root, ".git")),
    root,
    model: new Map(),
  };

  assertLoads(fixture, new Map());

  for (const [slot, action] of steps) {
    const path = paths[slot];
    assert.ok(path);
    applyAction(fixture, path, action);
  }
}

function applyAction(fixture: Fixture, path: ResourcePath, action: Action): void {
  if (action === "toggle-file") {
    if (existsSync(path)) {
      rmSync(path);
    } else {
      writeFileSync(path, "back");
    }
  } else if (action === "probe") {
    probe(fixture, path);
  } else {
    applySet(fixture, path, action);
  }
}

function drawSteps(tc: TestCase): Array<readonly [number, Action]> {
  return tc.draw(
    arrays(tuples(integers({ minValue: 0, maxValue: SLOTS - 1 }), sampledFrom(ACTIONS)), {
      maxSize: 14,
    }),
  );
}

describe("state properties", () => {
  test(
    "loading arbitrary JSON-ish documents never throws and yields well-formed overrides",
    () => {
      withLoader((load) => {
        assertProperty("state", "load-never-throws", (tc) => {
          assertWellFormed(load(JSON.stringify(tc.draw(document))));
        });
      });
      assertBothOutcomes();
    },
    propertyTimeout(timeoutOverTenfold(90_000, 6200)),
  );

  test(
    "loading arbitrary text never throws",
    () => {
      withLoader((load) => {
        assertProperty("state", "load-text", (tc) => {
          assertWellFormed(load(tc.draw(text({ maxSize: 40 }))));
        });
      });
    },
    propertyTimeout(timeoutOverTenfold(30_000, 500)),
  );

  test(
    "set/clear sequences match a map model, survive reload, and round-trip file bytes",
    () => {
      withWorkspace((workspace) => {
        assertProperty("state", "set-clear-model", (tc) => {
          assertSequence(workspace, drawSteps(tc));
        });
      });
    },
    propertyTimeout(timeoutOverTenfold(150_000, 10_500)),
  );

  test("a stale entry is pruned by the next update (example)", () => {
    withWorkspace((workspace) => {
      assertSequence(workspace, [
        [0, "enabled"],
        [1, "disabled"],
        [0, "toggle-file"],
        [2, "enabled"],
        [0, "probe"],
        [1, "probe"],
      ]);
    });
  });
});

const v7Values = sampledFrom<ToggleValue>(["enabled", "disabled"]);

function drawV7(tc: TestCase, root: string) {
  const token = tc.draw(integers({ minValue: 0, maxValue: 999 }), "path suffix");
  const absolute = join(root, `global-${token}.md`);
  const repo = join(root, `repo-${token}`, ".git");
  const suffix = tc.draw(sampledFrom(["AGENTS.md", "web/AGENTS.md", "café/SKILL.md"]));
  const fileValue = tc.draw(v7Values);
  const repoValue = tc.draw(v7Values);
  const files = { [absolute]: fileValue };
  const relativeChoices = { [suffix]: repoValue };
  const repositories = { [repo]: relativeChoices };
  const valid = { version: 7, files, repositories };
  const expected = {
    files: new Map([[absolute, fileValue]]),
    repositories: new Map([[repo, new Map([[suffix, repoValue]])]]),
  };
  const invalid = {
    "duplicate-file": { ...valid, files: { ...files, [`${absolute}/`]: repoValue } },
    "duplicate-repo": {
      ...valid,
      repositories: { ...repositories, [`${repo}/`]: { other: fileValue } },
    },
    "duplicate-relative": {
      ...valid,
      repositories: { [repo]: { ...relativeChoices, [`${suffix}/`]: fileValue } },
    },
    "bad-value": { ...valid, files: { [absolute]: "default" } },
    "relative-file-key": { ...valid, files: { [suffix]: fileValue } },
    "absolute-relative-key": { ...valid, repositories: { [repo]: { [absolute]: repoValue } } },
    "escaping-relative-key": {
      ...valid,
      repositories: { [repo]: { [`../${suffix}`]: repoValue } },
    },
  };
  return { valid, expected, invalid };
}

const v7Labels = [
  "duplicate-file",
  "duplicate-repo",
  "duplicate-relative",
  "valid-v7-nonempty",
  "corrupt-current-with-legacy",
] as const;

function assertRefusesUpdate(store: ToggleStateFile, path: string, bytes: string, tag: string) {
  writeFileSync(path, bytes);
  const load = store.load();
  const change = store.set(resourcePathId(join(dirname(path), "unused.md"), "/"), "enabled");
  assert.ok(Result.isFailure(load));
  assert.ok(Result.isFailure(change));
  assert.equal(load.failure._tag, tag);
  assert.equal(change.failure._tag, tag);
  assert.equal(readFileSync(path, "utf8"), bytes);
}

function v7Fixture(root: string) {
  const path = join(root, "current.json");
  const legacy = join(root, "legacy.json");
  writeFileSync(
    legacy,
    JSON.stringify({ version: 6, overrides: { [join(root, "legacy.md")]: "enabled" } }),
  );
  return { path, store: new ToggleStateFile(path, legacy) };
}

function assertLoaded(result: ToggleStateResult) {
  assert.ok(Result.isSuccess(result));
  return result.success;
}

function drawAtomicDocument(tc: TestCase, root: string) {
  const first = tc.draw(v7Values, "previous choice");
  const side = tc.draw(v7Values, "untouched choice");
  const suffix = tc.draw(integers({ minValue: 0, maxValue: 100 }), "file suffix");
  return {
    first,
    next: opposite(first),
    slot: resourcePathId(join(root, `atomic-${suffix}.md`), "/"),
    side,
    other: resourcePathId(join(root, "keep.md"), "/"),
    path: join(root, "atomic.json"),
  };
}

function atomicSave(
  fixture: ReturnType<typeof drawAtomicDocument>,
  hit: (label: (typeof atomicLabels)[number]) => void,
) {
  const { path, slot, first, next, other, side } = fixture;
  const store = new ToggleStateFile(path);
  rmSync(path, { force: true });
  writeFileSync(other, "keep");
  assertLoaded(store.set(other, side));
  assertLoaded(store.set(slot, first));
  const oldBytes = readFileSync(path, "utf8");
  const fd = openSync(path, "r");
  try {
    assertLoaded(store.set(slot, next));
    assert.equal(readFileSync(fd, "utf8"), oldBytes);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
      version: 7,
      files: { [slot]: next, [other]: side },
      repositories: {},
    });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    hit("old-fd-after-replace");
  } finally {
    closeSync(fd);
  }
  const failure = checkRenameFailure(store, fixture);
  hit("rename-fault-after-write");
  return failure;
}

function checkRenameFailure(
  store: ToggleStateFile,
  fixture: ReturnType<typeof drawAtomicDocument>,
) {
  const { path, slot, first, other, side } = fixture;
  const saved = readFileSync(path, "utf8");
  const directoryBefore = readdirSync(dirname(path)).toSorted();
  const io = vi.spyOn(fs, "renameSync").mockImplementationOnce((source, destination) => {
    assert.equal(destination, path);
    assert.deepEqual(JSON.parse(readFileSync(source, "utf8")), {
      version: 7,
      files: { [slot]: first, [other]: side },
      repositories: {},
    });
    throw Object.assign(new Error("fixture I/O failure"), { code: "EIO", syscall: "rename" });
  });
  try {
    syncBuiltinESMExports();
    const result = store.set(slot, first);
    assert.ok(Result.isFailure(result));
    assert.equal(result.failure._tag, "ToggleStateUnavailable");
    assert.equal(io.mock.calls.length, 1);
    assert.equal(readFileSync(path, "utf8"), saved);
    assert.deepEqual(readdirSync(dirname(path)).toSorted(), directoryBefore);
    return result.failure;
  } finally {
    io.mockRestore();
    syncBuiltinESMExports();
  }
}

const atomicLabels = ["old-fd-after-replace", "rename-fault-after-write"] as const;
const opposite = (value: ToggleValue): ToggleValue =>
  value === "enabled" ? "disabled" : "enabled";

const repoPaths = ["AGENTS.md", "nested/AGENTS.md"] as const;
type RepoChoice = ToggleValue | "default";

function policyWorkspace(root: string) {
  const git = realWorktrees(root);
  const checkouts = [git.main, git.first, git.second, git.other];
  const project = checkouts.map((checkout) =>
    repoPaths.map((key) => fixtureResource(fixtureFile(join(checkout, key)), "instruction", key)),
  );
  const globalSuffix = ".fixture-agent/AGENTS.md";
  const globals = checkouts.map((checkout) =>
    fixtureResource(fixtureFile(join(checkout, globalSuffix)), "instruction", globalSuffix),
  );
  const head = globals[0];
  assert.ok(head);
  const global = { ...head, origin: "global" as const };
  const globalProbes = [global, ...globals.slice(1)];
  return { ...git, project, global, globalProbes, path: join(root, "choices.json") };
}

type RepoWorkspace = ReturnType<typeof policyWorkspace>;

function repoModel(workspace: RepoWorkspace) {
  const choices = new Map<string, ToggleValue>();
  const commons = [
    workspace.common,
    workspace.common,
    workspace.common,
    join(workspace.other, ".git"),
  ];
  const store = new ToggleStateFile(workspace.path);
  rmSync(workspace.path, { force: true });

  function set(checkout: number, slot: number, value: RepoChoice) {
    const resource = slot === 2 ? workspace.global : workspace.project[checkout]?.[slot];
    const common = commons[checkout];
    assert.ok(resource && common !== undefined);
    const key = slot === 2 ? resource.id : `${common}\0${resource.label}`;
    assertLoaded(store.set(resource.id, value));
    if (value === "default") {
      choices.delete(key);
    } else {
      choices.set(key, value);
    }
  }

  function check(resources: ReadonlyArray<ToggleResource>) {
    const loaded = assertLoaded(new ToggleStateFile(workspace.path).load());
    const actual = new Map<string, ToggleValue>(loaded.files);
    for (const [common, byPath] of loaded.repositories) {
      for (const [path, value] of byPath) {
        actual.set(`${common}\0${path}`, value);
      }
    }
    assert.deepEqual(actual, choices);
    checkRepoPolicy(workspace, loaded, resources, choices);
  }
  return { set, check };
}

function checkRepoPolicy(
  workspace: RepoWorkspace,
  loaded: ToggleOverrides,
  resources: ReadonlyArray<ToggleResource>,
  choices: ReadonlyMap<string, ToggleValue>,
) {
  const policy = new ResourcePolicy(loaded);
  const matcher = disabledResourceMatcher(resources, loaded, new Set());
  for (const resource of resources) {
    const common = resource.id.startsWith(`${workspace.other}/`)
      ? join(workspace.other, ".git")
      : workspace.common;
    const key = resource.origin === "global" ? resource.id : `${common}\0${resource.label}`;
    const expected = choices.get(key) ?? "enabled";
    assert.equal(policy.value(resource), expected, resource.id);
    assert.equal(
      matcher.match(resource.id),
      expected === "disabled" ? resource.label : undefined,
      resource.id,
    );
  }
}

const repoLabels = [
  "linked-writes-main-reads",
  "linked-reset",
  "other-repo-same-key",
  "global-in-git",
  "missing-repo-entry-survives",
] as const;

function worktreeSequence(
  tc: TestCase,
  workspace: RepoWorkspace,
  hit: (label: (typeof repoLabels)[number]) => void,
) {
  const writer = tc.draw(integers({ minValue: 1, maxValue: 2 }), "linked writer");
  const suffix = tc.draw(integers({ minValue: 0, maxValue: 1 }), "relative path index");
  const tail = tc.draw(
    arrays(
      tuples(
        integers({ minValue: 0, maxValue: 3 }),
        integers({ minValue: 0, maxValue: 2 }),
        sampledFrom<RepoChoice>(["enabled", "disabled", "default"]),
      ),
      { maxSize: 3 },
    ),
    "additional toggles",
  );
  const model = repoModel(workspace);
  model.set(writer, suffix, "disabled");
  model.check(
    selectProbes(workspace, [
      [0, suffix],
      [3 - writer, suffix],
      [0, 1 - suffix],
    ]),
  );
  hit("linked-writes-main-reads");
  whileRepositoryMissing(workspace, () => {
    model.set(3, 1 - suffix, "disabled");
  });
  model.check(
    selectProbes(workspace, [
      [2, suffix],
      [3, 1 - suffix],
    ]),
  );
  hit("missing-repo-entry-survives");
  model.set(3, suffix, "enabled");
  model.set(0, 2, "disabled");
  model.check([...selectProbes(workspace, [[3, suffix]]), ...workspace.globalProbes]);
  hit("other-repo-same-key");
  hit("global-in-git");
  model.set(3 - writer, suffix, "default");
  model.check(
    selectProbes(workspace, [
      [writer, suffix],
      [0, suffix],
    ]),
  );
  hit("linked-reset");
  for (const step of tail) {
    model.set(...step);
    const [checkout, slot] = step;
    model.check(
      selectProbes(workspace, [
        [checkout, slot],
        [0, slot],
      ]),
    );
  }
}

function selectProbes(workspace: RepoWorkspace, slots: ReadonlyArray<readonly [number, number]>) {
  return slots.map(([checkout, slot]) => {
    const resource = slot === 2 ? workspace.global : workspace.project[checkout]?.[slot];
    assert.ok(resource);
    return resource;
  });
}

function whileRepositoryMissing(workspace: RepoWorkspace, run: () => void) {
  const moved = join(workspace.root, "away");
  renameSync(workspace.main, moved);
  try {
    assert.equal(existsSync(workspace.common), false);
    run();
  } finally {
    renameSync(moved, workspace.main);
  }
}

describe("v7 state and worktree properties", () => {
  test(
    "v7 loads exact choices and refuses malformed updates without fallback or rewrite",
    async () => {
      await withPolicyDirectory(async (root) => {
        const { path, store } = v7Fixture(root);
        return reachRun(propertySettings(100), v7Labels, (tc, hit) => {
          const { valid, expected, invalid } = drawV7(tc, root);
          writeFileSync(path, JSON.stringify(valid));
          assert.deepEqual(assertLoaded(store.load()), expected);
          hit("valid-v7-nonempty");
          const kind = tc.draw(
            sampledFrom<keyof typeof invalid>([
              "duplicate-file",
              "duplicate-repo",
              "duplicate-relative",
              "bad-value",
              "relative-file-key",
              "absolute-relative-key",
              "escaping-relative-key",
            ]),
            "malformation",
          );
          assertRefusesUpdate(store, path, JSON.stringify(invalid[kind]), "ToggleStateMalformed");
          markInvalidV7(kind, hit);
          const broken = tc.draw(
            sampledFrom(["{", '{"version":7,', "[invalid]"]),
            "corrupt current state",
          );
          assertRefusesUpdate(store, path, broken, "ToggleStateInvalidJson");
          hit("corrupt-current-with-legacy");
        });
      });
    },
    propertyTimeout(5000, 100),
  );

  test(
    "state writes replace the old inode privately and preserve it across failed rename",
    async () => {
      await withPolicyDirectory(async (root) =>
        reachRun(propertySettings(100), atomicLabels, (tc, hit) => {
          const failure = atomicSave(drawAtomicDocument(tc, root), hit);
          assert.equal(failure.operation, "update");
          assert.equal(failure.code, "EIO");
        }),
      );
    },
    propertyTimeout(5000, 100),
  );

  test(
    "linked worktree action traces share only corresponding repository choices",
    async () => {
      await withPolicyDirectory(async (root) => {
        const workspace = policyWorkspace(root);
        vi.stubEnv("PI_CODING_AGENT_DIR", dirname(workspace.global.id));
        vi.stubEnv("HOME", root);
        try {
          await reachRun(propertySettings(100), repoLabels, (tc, hit) => {
            worktreeSequence(tc, workspace, hit);
          });
          assert.ok(existsSync(workspace.common));
        } finally {
          vi.unstubAllEnvs();
        }
      });
    },
    propertyTimeout(5000, 100),
  );
});

function markInvalidV7(kind: string, hit: (label: (typeof v7Labels)[number]) => void) {
  switch (kind) {
    case "duplicate-file":
    case "duplicate-repo":
    case "duplicate-relative": {
      hit(kind);
      break;
    }
    default: {
      break;
    }
  }
}
