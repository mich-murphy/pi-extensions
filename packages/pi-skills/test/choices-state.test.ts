import fs, {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { Result } from "effect";
import { checkSync, lockSync, unlockSync } from "proper-lockfile";
import { describe, expect, test, vi } from "vitest";
import { resourcePathId } from "../resource-path.ts";
import { ToggleStateFile } from "../state.ts";
import type { ToggleStateResult } from "../state.ts";
import { mainCheckout, workspace, writeFile } from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { unavailableState } from "./support/state-errors.ts";

const empty = { files: new Map(), repositories: new Map() };
const emptyV7 = '{\n  "version": 7,\n  "files": {},\n  "repositories": {}\n}\n';

function failure(result: ToggleStateResult, fields: object) {
  const error = Result.isFailure(result) ? result.failure : undefined;
  if (error === undefined) {
    throw new Error("Expected a state error");
  }
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe(error._tag);
  expect(error).toMatchObject(fields);
  return error;
}

function syncFsSpy(scope: DisposableStack, spy: { mockRestore: () => void }): void {
  scope.defer(() => {
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
}

function denyStateRead(scope: DisposableStack, target: string, error: Error) {
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    if (args[0] === target) {
      throw error;
    }
    return read(...args);
  });
  syncFsSpy(scope, spy);
  return spy;
}

function moveDirectoryAfterRead(scope: DisposableStack, statePath: string, to: string) {
  const read = fs.readFileSync;
  const spy = vi.spyOn(fs, "readFileSync").mockImplementation((...args) => {
    const bytes = read(...args);
    if (args[0] === statePath) {
      fs.renameSync(dirname(statePath), to);
    }
    return bytes;
  });
  syncFsSpy(scope, spy);
  return spy;
}

function failResourceStat(scope: DisposableStack, resourcePath: string, error: Error) {
  const stat = fs.statSync;
  syncFsSpy(
    scope,
    vi.spyOn(fs, "statSync").mockImplementation((path, options) => {
      if (path === resourcePath) {
        throw error;
      }
      return stat(path, options);
    }),
  );
}

function onReplacement(
  scope: DisposableStack,
  target: string,
  replace: (candidate: fs.PathLike, commit: () => void) => void,
): void {
  const rename = fs.renameSync;
  syncFsSpy(
    scope,
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === target) {
        replace(from, () => {
          rename(from, to);
        });
      } else {
        rename(from, to);
      }
    }),
  );
}

function rejectRedundantRemoval(
  scope: DisposableStack,
  alreadyReplaced: ReadonlySet<fs.PathLike>,
): void {
  const remove = fs.rmSync;
  syncFsSpy(
    scope,
    vi.spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (alreadyReplaced.has(path)) {
        throw Object.assign(new Error("unexpected removal after rename"), {
          code: "EACCES",
          syscall: "unlink",
        });
      }
      remove(path, options);
    }),
  );
}

type LockFileSystem = Pick<typeof fs, "rmdirSync">;

function hasRmdirSync(value: unknown): value is LockFileSystem {
  return (
    typeof value === "object" &&
    value !== null &&
    "rmdirSync" in value &&
    typeof value.rmdirSync === "function"
  );
}

function lockFileSystem(): LockFileSystem {
  const requireFromLockfile = createRequire(import.meta.resolve("proper-lockfile"));
  const fileSystem: unknown = requireFromLockfile("graceful-fs");
  if (!hasRmdirSync(fileSystem)) {
    throw new TypeError("proper-lockfile's filesystem has no rmdirSync");
  }
  return fileSystem;
}

function errorAfterLockRemoval(path: string, error: Error) {
  const fileSystem = lockFileSystem();
  const rmdir = fileSystem.rmdirSync;
  return vi.spyOn(fileSystem, "rmdirSync").mockImplementation((entry) => {
    rmdir(entry);
    if (entry === `${path}.lock`) {
      throw error;
    }
  });
}

function replacementFixture(w: Workspace) {
  const path = join(w.agentDir, "state.json");
  const target = resourcePathId(writeFile(join(w.root, "atomic-0.md"), "target"), "/");
  const side = writeFile(join(w.root, "keep.md"), "keep");
  const before = `{
  "version": 7,
  "files": {
    ${JSON.stringify(target)}: "enabled",
    ${JSON.stringify(side)}: "enabled"
  },
  "repositories": {}
}
`;
  const after = `{
  "version": 7,
  "files": {
    ${JSON.stringify(target)}: "disabled",
    ${JSON.stringify(side)}: "enabled"
  },
  "repositories": {}
}
`;
  const store = new ToggleStateFile(writeFile(path, before));
  const committed = {
    files: new Map([
      [target, "disabled"],
      [side, "enabled"],
    ]),
    repositories: new Map(),
  };
  return { path, target, side, store, before, after, committed };
}

describe("Saving choices on disk", () => {
  test("ignores the retired state filename and leaves its choices untouched on save", () => {
    using w = workspace();
    const current = join(w.agentDir, "pi-skills.json");
    const kept = writeFile(join(w.root, "kept", "SKILL.md"), "kept");
    const added = writeFile(join(w.root, "added", "SKILL.md"), "added");
    const raw = `{"version":7,"files":{${JSON.stringify(kept)}:"disabled"},"repositories":{}}\n`;
    const legacy = writeFile(join(w.agentDir, "pi-skill-toggle.json"), raw);
    const store = new ToggleStateFile();
    expect(Result.getOrThrow(store.load())).toStrictEqual(empty);
    expect(readdirSync(w.agentDir)).toStrictEqual(["pi-skill-toggle.json"]);
    const committed = { files: new Map([[added, "enabled"]]), repositories: new Map() };
    expect(Result.getOrThrow(store.set(resourcePathId(added, "/"), "enabled"))).toStrictEqual(
      committed,
    );
    expect(Result.getOrThrow(new ToggleStateFile().load())).toStrictEqual(committed);
    expect(readFileSync(current, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(added)}: "enabled"\n  },\n  "repositories": {}\n}\n`,
    );
    expect(readFileSync(legacy, "utf8")).toBe(raw);
    expect(readdirSync(w.agentDir).toSorted()).toStrictEqual([
      "pi-skill-toggle.json",
      "pi-skills.json",
    ]);
  });

  test("uses an explicit state path without creating its directory on load", () => {
    using w = workspace();
    const current = join(w.root, "custom", "current.json");
    const store = new ToggleStateFile(current);
    expect(Result.getOrThrow(store.load())).toStrictEqual(empty);
    expect(existsSync(dirname(current))).toBe(false);
    const kept = writeFile(join(w.root, "kept", "SKILL.md"), "kept");
    const added = writeFile(join(w.root, "added", "SKILL.md"), "added");
    writeFile(
      current,
      `{"version":7,"files":{${JSON.stringify(kept)}:"disabled"},"repositories":{}}\n`,
    );
    expect(Result.getOrThrow(store.load())).toStrictEqual({
      files: new Map([[kept, "disabled"]]),
      repositories: new Map(),
    });
    const committed = {
      files: new Map([
        [kept, "disabled"],
        [added, "enabled"],
      ]),
      repositories: new Map(),
    };
    expect(Result.getOrThrow(store.set(resourcePathId(added, "/"), "enabled"))).toStrictEqual(
      committed,
    );
    expect(Result.getOrThrow(new ToggleStateFile(current).load())).toStrictEqual(committed);
    expect(readFileSync(current, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(added)}: "enabled",\n    ${JSON.stringify(kept)}: "disabled"\n  },\n  "repositories": {}\n}\n`,
    );
    expect(readdirSync(w.agentDir)).toStrictEqual([]);
  });

  test("rejects load and save when the state file is unreadable", () => {
    using w = workspace();
    const current = writeFile(join(w.agentDir, "pi-skills.json"), emptyV7);
    const legacy = writeFile(join(w.agentDir, "pi-skill-toggle.json"), emptyV7);
    const added = writeFile(join(w.root, "added", "SKILL.md"), "added");
    const store = new ToggleStateFile();
    const injected = Object.assign(new Error("cannot open current state"), {
      code: "EACCES",
      syscall: "open",
    });
    {
      using scope = new DisposableStack();
      const reads = denyStateRead(scope, current, injected);
      for (const [operation, result] of [
        ["load", store.load()],
        ["update", store.set(resourcePathId(added, "/"), "enabled")],
      ] as const) {
        const error = failure(result, {
          _tag: "ToggleStateUnavailable",
          operation,
          code: "EACCES",
          path: current,
          message: `Could not ${operation} pi-skills state at ${current}: permission denied. Check the file and folder permissions.`,
        });
        expect(error?.constructor.name).toBe("ToggleStateUnavailable");
        expect(error?.cause).toBe(injected);
        expect(Object.getOwnPropertyDescriptor(error, "cause")?.enumerable).toBe(true);
      }
      expect(reads.mock.calls.map(([path]) => path)).not.toContain(legacy);
    }
    expect(readFileSync(current, "utf8")).toBe(emptyV7);
    expect(readFileSync(legacy, "utf8")).toBe(emptyV7);
    expect(readdirSync(w.agentDir).toSorted()).toStrictEqual([
      "pi-skill-toggle.json",
      "pi-skills.json",
    ]);
  });

  test.each([
    ["Z", "a"],
    ["a", "Z"],
  ] as const)(
    "writes locale-sorted absolute choices with canonical bytes and private permissions after inserting %s then %s",
    (first, second) => {
      using w = workspace();
      const path = join(w.agentDir, "state.json");
      const store = new ToggleStateFile(path);
      const a = writeFile(join(w.root, "a", "SKILL.md"), "a");
      const z = writeFile(join(w.root, "Z", "SKILL.md"), "Z");
      const choices = { a: [a, "disabled"], Z: [z, "enabled"] } as const;
      for (const label of [first, second]) {
        const [file, value] = choices[label];
        Result.getOrThrow(store.set(resourcePathId(file, "/"), value));
      }
      expect(readFileSync(path, "utf8")).toBe(
        `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(a)}: "disabled",\n    ${JSON.stringify(z)}: "enabled"\n  },\n  "repositories": {}\n}\n`,
      );
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
        files: new Map([
          [a, "disabled"],
          [z, "enabled"],
        ]),
        repositories: new Map(),
      });
    },
  );

  test("an absent-choice probe creates canonical empty state or restores the previous bytes", () => {
    using w = workspace();
    const path = join(w.agentDir, "pi-skills.json");
    const store = new ToggleStateFile(path);
    const a = resourcePathId(writeFile(join(w.cwd, "a.md"), "a"), "/");
    const b = resourcePathId(writeFile(join(w.cwd, "b.md"), "b"), "/");
    Result.getOrThrow(store.set(a, "enabled"));
    Result.getOrThrow(store.set(a, "default"));
    expect(readFileSync(path, "utf8")).toBe(emptyV7);
    Result.getOrThrow(store.set(b, "disabled"));
    const before = readFileSync(path, "utf8");
    Result.getOrThrow(store.set(a, "disabled"));
    Result.getOrThrow(store.set(a, "default"));
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(Result.getOrThrow(store.set(b, "enabled"))).toStrictEqual({
      files: new Map([[b, "enabled"]]),
      repositories: new Map(),
    });
    Result.getOrThrow(store.set(b, "default"));
    expect(readFileSync(path, "utf8")).toBe(emptyV7);
  });

  test("sorts repositories and entries by locale and only removes a bucket when its last choice is cleared", () => {
    using w = workspace();
    const path = join(w.agentDir, "state.json");
    const a = mainCheckout(join(w.cwd, "a"));
    const z = mainCheckout(join(w.cwd, "Z"));
    const az = writeFile(join(w.cwd, "a", "Z.md"), "Z");
    const aa = writeFile(join(w.cwd, "a", "a.md"), "a");
    const za = writeFile(join(w.cwd, "Z", "a.md"), "a");
    const store = new ToggleStateFile(path);
    Result.getOrThrow(store.set(resourcePathId(za, "/"), "disabled"));
    Result.getOrThrow(store.set(resourcePathId(az, "/"), "enabled"));
    Result.getOrThrow(store.set(resourcePathId(aa, "/"), "disabled"));
    expect(readFileSync(path, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {},\n  "repositories": {\n    ${JSON.stringify(a)}: {\n      "a.md": "disabled",\n      "Z.md": "enabled"\n    },\n    ${JSON.stringify(z)}: {\n      "a.md": "disabled"\n    }\n  }\n}\n`,
    );
    expect(Result.getOrThrow(store.set(resourcePathId(aa, "/"), "default"))).toStrictEqual({
      files: new Map(),
      repositories: new Map([
        [a, new Map([["Z.md", "enabled"]])],
        [z, new Map([["a.md", "disabled"]])],
      ]),
    });
    Result.getOrThrow(store.set(resourcePathId(az, "/"), "default"));
    expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
      files: new Map(),
      repositories: new Map([[z, new Map([["a.md", "disabled"]])]]),
    });
  });

  test.each(["missing", "file in place of a parent folder"])(
    "prunes a stale absolute choice only on the next save with a %s",
    (condition) => {
      using w = workspace();
      const r0 = writeFile(join(w.root, "r0", "SKILL.md"), "r0");
      const r1 = writeFile(join(w.root, "r1", "SKILL.md"), "r1");
      const common = mainCheckout(w.cwd);
      const r2 = writeFile(join(w.cwd, "r2", "SKILL.md"), "r2");
      const store = new ToggleStateFile();
      Result.getOrThrow(store.set(resourcePathId(r0, "/"), "enabled"));
      Result.getOrThrow(store.set(resourcePathId(r1, "/"), "disabled"));
      rmSync(dirname(r0), { recursive: true });
      makeStaleParent(condition, dirname(r0));
      const path = join(w.agentDir, "pi-skills.json");
      const before = readFileSync(path, "utf8");
      expect(Result.getOrThrow(store.load())).toStrictEqual({
        files: new Map([
          [r0, "enabled"],
          [r1, "disabled"],
        ]),
        repositories: new Map(),
      });
      expect(readFileSync(path, "utf8")).toBe(before);
      const expected = {
        files: new Map([[r1, "disabled"]]),
        repositories: new Map([[common, new Map([["r2/SKILL.md", "enabled"]])]]),
      };
      expect(Result.getOrThrow(store.set(resourcePathId(r2, "/"), "enabled"))).toStrictEqual(
        expected,
      );
      expect(Result.getOrThrow(new ToggleStateFile().load())).toStrictEqual(expected);
    },
  );

  test("keeps an absolute choice if the file reappears before the next save", () => {
    using w = workspace();
    const a = resourcePathId(writeFile(join(w.cwd, "a.md"), "a"), "/");
    const b = resourcePathId(writeFile(join(w.cwd, "b.md"), "b"), "/");
    const store = new ToggleStateFile();
    Result.getOrThrow(store.set(a, "enabled"));
    rmSync(a);
    expect(Result.getOrThrow(store.load())).toStrictEqual({
      files: new Map([[a, "enabled"]]),
      repositories: new Map(),
    });
    writeFile(a, "restored");
    expect(Result.getOrThrow(store.set(b, "disabled"))).toStrictEqual({
      files: new Map([
        [a, "enabled"],
        [b, "disabled"],
      ]),
      repositories: new Map(),
    });
  });

  test("keeps an absolute choice that cannot be verified through a symlink loop", () => {
    using w = workspace();
    const loop = join(w.root, "loop");
    const inaccessible = join(loop, "SKILL.md");
    const accessible = writeFile(join(w.root, "accessible", "SKILL.md"), "accessible");
    symlinkSync("loop", loop);
    expect(() => statSync(inaccessible)).toThrow(expect.objectContaining({ code: "ELOOP" }));
    const path = writeFile(
      join(w.agentDir, "pi-skills.json"),
      `{"version":7,"files":{${JSON.stringify(inaccessible)}:"enabled"},"repositories":{}}`,
    );
    const store = new ToggleStateFile(path);
    Result.getOrThrow(store.set(resourcePathId(accessible, "/"), "disabled"));
    expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
      files: new Map([
        [inaccessible, "enabled"],
        [accessible, "disabled"],
      ]),
      repositories: new Map(),
    });
  });

  test.each([
    [0, "enabled", "disabled", "enabled"],
    [37, "enabled", "disabled", "disabled"],
    [63, "disabled", "enabled", "enabled"],
    [100, "disabled", "enabled", "disabled"],
  ] as const)(
    "leaves an open descriptor on the old bytes after replacing atomic-%i.md",
    (n, old, next, keep) => {
      using w = workspace();
      const path = join(w.agentDir, "state.json");
      const store = new ToggleStateFile(path);
      const target = writeFile(join(w.root, `atomic-${n}.md`), "target");
      const side = writeFile(join(w.root, "keep.md"), "keep");
      const targetId = resourcePathId(target, "/");
      const oldBytes = `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(target)}: "${old}",\n    ${JSON.stringify(side)}: "${keep}"\n  },\n  "repositories": {}\n}\n`;
      const newBytes = `{\n  "version": 7,\n  "files": {\n    ${JSON.stringify(target)}: "${next}",\n    ${JSON.stringify(side)}: "${keep}"\n  },\n  "repositories": {}\n}\n`;
      Result.getOrThrow(store.set(resourcePathId(side, "/"), keep));
      Result.getOrThrow(store.set(targetId, old));
      const fd = openSync(path, "r");
      try {
        Result.getOrThrow(store.set(targetId, next));
        expect(readFileSync(fd, "utf8")).toBe(oldBytes);
        expect(readFileSync(path, "utf8")).toBe(newBytes);
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
      } finally {
        closeSync(fd);
      }
    },
  );

  test("preserves the committed state when replacing it with a complete candidate fails", () => {
    using w = workspace();
    const { path, target, store, before, after, committed } = replacementFixture(w);
    const directory = readdirSync(w.agentDir);
    const attempts: Array<string> = [];
    const injected = Object.assign(new Error("replacement failed"), {
      code: "EIO",
      syscall: "rename",
    });
    {
      using scope = new DisposableStack();
      onReplacement(scope, path, (candidate) => {
        attempts.push(readFileSync(candidate, "utf8"));
        throw injected;
      });
      const error = failure(store.set(target, "disabled"), {
        _tag: "ToggleStateUnavailable",
        operation: "update",
        code: "EIO",
        path,
      });
      expect(error?.constructor.name).toBe("ToggleStateUnavailable");
      expect(error?.cause).toBe(injected);
      expect(attempts).toStrictEqual([after]);
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(readdirSync(w.agentDir)).toStrictEqual(directory);
    }
    expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(directory);
  });

  test("recreates the state parent if it moves after the stored choices were read", () => {
    using w = workspace();
    const { path, target, store, before, after, committed } = replacementFixture(w);
    const parked = join(w.root, "moved-agent");
    {
      using scope = new DisposableStack();
      const read = moveDirectoryAfterRead(scope, path, parked);
      expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
      expect(read).toHaveBeenCalledWith(path, "utf8");
    }
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readFileSync(join(parked, "state.json"), "utf8")).toBe(before);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test.each([
    Object.assign(new Error("unexpected stat failure"), { syscall: "stat" }),
    Object.assign(new Error("unexpected stat failure"), { code: "ENOENT" }),
    new TypeError("unexpected stat failure"),
  ])("does not discard a saved choice when a programmer fault interrupts its stat: %j", (error) => {
    using w = workspace();
    const { path, target, side, store, before } = replacementFixture(w);
    using scope = new DisposableStack();
    failResourceStat(scope, side, error);
    expect(() => store.set(target, "disabled")).toThrow(error);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("propagates an unexpected parser error instead of describing it as invalid state JSON", () => {
    using w = workspace();
    const { store, before, path } = replacementFixture(w);
    const error = new RangeError("unexpected parser failure");
    using parser = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw error;
    });
    expect(() => store.load()).toThrow(error);
    expect(parser).toHaveBeenCalledWith(before);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("reports the original replacement error if the candidate is already gone", () => {
    using w = workspace();
    const { path, target, store, before } = replacementFixture(w);
    using scope = new DisposableStack();
    const injected = Object.assign(new Error("failed replacement"), {
      code: "EIO",
      syscall: "rename",
    });
    onReplacement(scope, path, (candidate) => {
      rmSync(candidate);
      throw injected;
    });
    failure(store.set(target, "disabled"), { code: "EIO", cause: injected });
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("does not try to remove the gone temporary file after a successful replacement", () => {
    using w = workspace();
    const { path, target, store, after, committed } = replacementFixture(w);
    const replaced = new Set<fs.PathLike>();
    using scope = new DisposableStack();
    onReplacement(scope, path, (candidate, commit) => {
      commit();
      replaced.add(candidate);
    });
    rejectRedundantRemoval(scope, replaced);
    expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
    expect(replaced.size).toBe(1);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("leaves no debris when the temporary basename exceeds the filesystem limit", () => {
    using w = workspace();
    const id = resourcePathId(writeFile(join(w.root, "a.md"), "a"), "/");
    const path = writeFile(join(w.agentDir, `${"s".repeat(230)}.json`), emptyV7);
    const original = readdirSync(w.agentDir);
    failure(new ToggleStateFile(path).set(id, "enabled"), {
      _tag: "ToggleStateUnavailable",
      operation: "update",
      code: "ENAMETOOLONG",
      path,
    });
    expect(readFileSync(path, "utf8")).toBe(emptyV7);
    expect(readdirSync(w.agentDir)).toStrictEqual(original);
    const fitting = join(w.agentDir, `${"s".repeat(209)}.json`);
    Result.getOrThrow(new ToggleStateFile(fitting).set(id, "enabled"));
    expect(Result.getOrThrow(new ToggleStateFile(fitting).load())).toStrictEqual({
      files: new Map([[id, "enabled"]]),
      repositories: new Map(),
    });
  });

  test("throws a programmer TypeError for a NUL in the supplied state path", () => {
    using w = workspace();
    const store = new ToggleStateFile(join(w.agentDir, "bad\0path.json"));
    const id = resourcePathId(join(w.cwd, "a.md"), "/");
    expect(() => store.load()).toThrow(TypeError);
    expect(() => store.set(id, "enabled")).toThrow(TypeError);
    expect(readdirSync(w.agentDir)).toStrictEqual([]);
  });

  test.each([
    [
      "a folder as the current path",
      "EISDIR",
      "the path is a folder, not a file. Move the folder away.",
      makeFolder,
    ],
    [
      "a file as the parent of the current path",
      "ENOTDIR",
      "part of the path is a file, not a folder. Check the agent directory path.",
      makeFileParent,
    ],
    [
      "a symlink loop as the current path",
      "ELOOP",
      "the file system reported ELOOP. Check the file, its folder permissions and free disk space.",
      makeLoop,
    ],
  ] as const)("rejects load and save with %s", (_, code, reason, prepare) => {
    using w = workspace();
    const path = join(w.root, "target", "deeper", "state.json");
    const added = writeFile(join(w.root, "added", "SKILL.md"), "added");
    const verify = prepare(path);
    const store = new ToggleStateFile(path);
    failure(store.load(), {
      _tag: "ToggleStateUnavailable",
      operation: "load",
      path,
      code,
      message: `Could not load pi-skills state at ${path}: ${reason}`,
    });
    failure(store.set(resourcePathId(added, "/"), "enabled"), {
      _tag: "ToggleStateUnavailable",
      operation: "update",
      path,
      code,
      message: `Could not update pi-skills state at ${path}: ${reason}`,
    });
    expect(readdirSync(w.agentDir)).toStrictEqual([]);
    verify();
  });

  test("rejects an in-process competing save before reading and can save again after release", () => {
    using w = workspace();
    const path = join(w.agentDir, "pi-skills.json");
    const store = new ToggleStateFile(path);
    const a = resourcePathId(writeFile(join(w.root, "a.md"), "a"), "/");
    const b = resourcePathId(writeFile(join(w.root, "b.md"), "b"), "/");
    expect(existsSync(path)).toBe(false);
    Result.getOrThrow(store.set(a, "disabled"));
    const before = readFileSync(path, "utf8");
    const unlock = lockSync(path, { realpath: false });
    const busy = {
      _tag: "ToggleStateUnavailable",
      operation: "update",
      path,
      code: "ELOCKED",
      message: `Could not update pi-skills state at ${path}: another Pi session is saving its /skills choices. Try again.`,
    };
    try {
      const error = failure(store.set(b, "disabled"), busy);
      expect(error?.cause).not.toHaveProperty("syscall");
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(Result.getOrThrow(store.load())).toStrictEqual({
        files: new Map([[a, "disabled"]]),
        repositories: new Map(),
      });
      writeFile(path, "{");
      failure(store.set(b, "disabled"), busy);
      expect(readFileSync(path, "utf8")).toBe("{");
    } finally {
      writeFile(path, before);
      unlock();
    }
    Result.getOrThrow(store.set(b, "disabled"));
    expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual({
      files: new Map([
        [a, "disabled"],
        [b, "disabled"],
      ]),
      repositories: new Map(),
    });
    expect(readdirSync(w.agentDir)).toStrictEqual(["pi-skills.json"]);
  });

  test("holds the lock during replacement and releases it when the save finishes", () => {
    using w = workspace();
    const { path, target, store, after, committed } = replacementFixture(w);
    const duringReplacement: Array<boolean> = [];
    using scope = new DisposableStack();
    onReplacement(scope, path, (_, commit) => {
      duringReplacement.push(checkSync(path, { realpath: false }));
      commit();
    });
    expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
    expect(duringReplacement).toStrictEqual([true]);
    expect(checkSync(path, { realpath: false })).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("reports a committed save as successful when the lock was already released", () => {
    using w = workspace();
    const { path, target, store, after, committed } = replacementFixture(w);
    const released: Array<boolean> = [];
    using scope = new DisposableStack();
    onReplacement(scope, path, (_, commit) => {
      commit();
      unlockSync(path, { realpath: false });
      released.push(true);
    });
    expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
    expect(released).toStrictEqual([true]);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("reports a committed save as successful after an EACCES unlock error", () => {
    using w = workspace();
    const { path, target, store, after, committed } = replacementFixture(w);
    const injected = Object.assign(new Error("unlock denied"), {
      code: "EACCES",
      syscall: "rmdir",
    });
    using removal = errorAfterLockRemoval(path, injected);
    expect(Result.getOrThrow(store.set(target, "disabled"))).toStrictEqual(committed);
    expect(removal).toHaveBeenCalledWith(`${path}.lock`);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test("propagates an unlock error without an errno after committing the new choices", () => {
    using w = workspace();
    const { path, target, store, after, committed } = replacementFixture(w);
    const injected = new TypeError("unexpected unlock error");
    using removal = errorAfterLockRemoval(path, injected);
    expect(() => store.set(target, "disabled")).toThrow(injected);
    expect(removal).toHaveBeenCalledWith(`${path}.lock`);
    expect(Result.getOrThrow(new ToggleStateFile(path).load())).toStrictEqual(committed);
    expect(readFileSync(path, "utf8")).toBe(after);
    expect(readdirSync(w.agentDir)).toStrictEqual(["state.json"]);
  });

  test.each([
    ["EACCES", "permission denied. Check the file and folder permissions."],
    ["EPERM", "operation not permitted. Check the file and folder permissions."],
    ["ENOSPC", "the disk is full. Free some space and try again."],
    ["EDQUOT", "the disk quota is used up. Free some space and try again."],
    ["EROFS", "the file system is read-only. Use a writable agent directory."],
    [
      "EIO",
      "the file system reported EIO. Check the file, its folder permissions and free disk space.",
    ],
  ])("provides actionable advice for %s without including the cause text", (code, advice) => {
    const cause = new Error("raw OS reason https://example.invalid/private\u001b");
    const error = unavailableState("update", "/state.json", code, cause);
    expect(error.message).toBe(`Could not update pi-skills state at /state.json: ${advice}`);
    expect(error.cause).toBe(cause);
  });

  test("escapes controls and omits URLs from both parts of an unknown filesystem diagnostic", () => {
    const path = "/state/\u202e https://example.invalid/private";
    const code = "E\u001b HTTPS://example.invalid/private";
    const error = unavailableState("update", path, code, undefined);
    expect(error.message).toBe(
      String.raw`Could not update pi-skills state at /state/\u202e [URL omitted]: the file system reported E\u001b [URL omitted]. Check the file, its folder permissions and free disk space.`,
    );
    expect([error.path, error.code]).toStrictEqual([path, code]);
  });

  test("sanitizes and independently truncates the system path and error code", () => {
    const path = `/state/\u001b\u202e ${"😀".repeat(251)}c HTTPS://example.invalid/private`;
    const code = `E\u009f ${"k".repeat(504)} https://example.invalid/private`;
    const error = unavailableState("load", path, code, undefined);
    expect(error.message).toBe(
      `Could not load pi-skills state at /state/\\u001b\\u202e ${"😀".repeat(244)}\ud83d...: the file system reported E\\u009f ${"k".repeat(501)}.... Check the file, its folder permissions and free disk space.`,
    );
    expect([error.path, error.code]).toStrictEqual([path, code]);
  });
});

function makeStaleParent(condition: string, path: string): void {
  if (condition !== "missing") {
    writeFile(path, "not a directory");
  }
}

function makeFolder(path: string): () => void {
  mkdirSync(path, { recursive: true });
  return () => {
    expect(statSync(path).isDirectory()).toBe(true);
    expect(readdirSync(dirname(path))).toStrictEqual(["state.json"]);
  };
}

function makeFileParent(path: string): () => void {
  const parent = writeFile(dirname(dirname(path)), "not a directory");
  return () => {
    expect(readFileSync(parent, "utf8")).toBe("not a directory");
  };
}

function makeLoop(path: string): () => void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync("state.json", path);
  return () => {
    expect(readlinkSync(path)).toBe("state.json");
    expect(readdirSync(dirname(path))).toStrictEqual(["state.json"]);
  };
}
