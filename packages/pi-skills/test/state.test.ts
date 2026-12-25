import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Result } from "effect";
import type { Schema } from "effect";
import { lockSync } from "proper-lockfile";
import { afterEach, assert, describe, expect, test } from "vitest";
import { resourcePathId } from "../resource-path";
import type { ResourcePath } from "../resource-path";
import type { ToggleOverrides } from "../resources";
import { ToggleStateFile, ToggleStateMalformed } from "../state";
import type { ToggleStateError, ToggleStateResult } from "../state";

const FILE_NAME_MAX_BYTES = 255;
const temporaryDirectories: Array<string> = [];
const OTHER_SESSION = `
  const { readFileSync, renameSync, writeFileSync } = require("node:fs");
  const { lockSync } = require("proper-lockfile");
  const [path, ...ids] = process.argv.slice(1);
  const lock = () => {
    for (;;) {
      try {
        return lockSync(path, { realpath: false });
      } catch (error) {
        if (error.code !== "ELOCKED") throw error;
      }
    }
  };
  process.stdout.write("ready");
  for (const id of ids) {
    const release = lock();
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.files[id] = "disabled";
    writeFileSync(path + ".other", JSON.stringify(state));
    renameSync(path + ".other", path);
    release();
  }
`;

type StateDocument = typeof Schema.Json.Type;

function testContext() {
  const directory = mkdtempSync(join(tmpdir(), "pi-skills-"));
  temporaryDirectories.push(directory);
  const statePath = join(directory, "state", "pi-skills.json");

  const writeState = (state: StateDocument): void => {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, typeof state === "string" ? state : JSON.stringify(state));
  };

  const resourceFile = (name: string): ResourcePath => {
    const path = join(directory, name, "SKILL.md");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name);

    return resourcePathId(path, directory);
  };

  return { directory, statePath, writeState, resourceFile, store: new ToggleStateFile(statePath) };
}

function overrides(result: ToggleStateResult): ToggleOverrides["files"] {
  if (Result.isFailure(result)) {
    throw new Error(result.failure.message, { cause: result.failure });
  }

  return result.success.files;
}

function failureOf(result: ToggleStateResult): ToggleStateError {
  if (Result.isSuccess(result)) {
    throw new Error("expected the state operation to fail");
  }

  return result.failure;
}

function saveWhenFree(store: ToggleStateFile, id: ResourcePath): ToggleStateResult {
  let result = store.set(id, "disabled");

  while (
    Result.isFailure(result) &&
    result.failure._tag === "ToggleStateUnavailable" &&
    result.failure.code === "ELOCKED"
  ) {
    result = store.set(id, "disabled");
  }

  return result;
}

describe("toggleStateFile", () => {
  afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("persists overrides by path, sorted, in a private file", () => {
    const context = testContext();
    const second = context.resourceFile("b");
    const first = context.resourceFile("a");

    overrides(context.store.set(second, "enabled"));
    const saved = overrides(context.store.set(first, "disabled"));

    expect([...saved]).toStrictEqual([
      [second, "enabled"],
      [first, "disabled"],
    ]);
    expect(overrides(new ToggleStateFile(context.statePath).load())).toStrictEqual(saved);
    expect(readFileSync(context.statePath, "utf8")).toBe(
      `${JSON.stringify({ version: 7, files: { [first]: "disabled", [second]: "enabled" }, repositories: {} }, null, 2)}\n`,
    );
    expect(statSync(context.statePath).mode & 0o777).toBe(0o600);
  });

  test("preserves an unverifiable ELOOP entry while updating an accessible resource", () => {
    const context = testContext();
    const accessible = context.resourceFile("accessible");
    const loop = join(context.directory, "loop");
    symlinkSync("loop", loop);
    const unverifiable = resourcePathId(join(loop, "SKILL.md"), context.directory);
    context.writeState({ version: 7, repositories: {}, files: { [unverifiable]: "enabled" } });

    const saved = overrides(context.store.set(accessible, "disabled"));

    expect([...saved]).toStrictEqual([
      [unverifiable, "enabled"],
      [accessible, "disabled"],
    ]);
    expect(JSON.parse(readFileSync(context.statePath, "utf8"))).toStrictEqual({
      version: 7,
      repositories: {},
      files: { [accessible]: "disabled", [unverifiable]: "enabled" },
    });
  });

  test.each<readonly [string, StateDocument, ToggleStateError["_tag"]]>([
    ["array overrides", { version: 7, repositories: {}, files: [] }, "ToggleStateMalformed"],
    ["invalid JSON", "{", "ToggleStateInvalidJson"],
    ["a newer version", { version: 8, repositories: {}, files: {} }, "ToggleStateTooNew"],
  ])("returns %s as a typed failure without replacing the file", (_name, malformed, tag) => {
    const context = testContext();
    context.writeState(malformed);
    const before = readFileSync(context.statePath, "utf8");

    const loadFailure = failureOf(context.store.load());
    expect(loadFailure).toBeInstanceOf(Error);
    expect(loadFailure).toMatchObject({ _tag: tag, name: tag });
    const updateFailure = failureOf(context.store.set(context.resourceFile("skill"), "disabled"));
    expect(updateFailure).toBeInstanceOf(Error);
    expect(updateFailure).toMatchObject({ _tag: tag, name: tag });
    expect(readFileSync(context.statePath, "utf8")).toBe(before);
  });

  test("tells the user exactly what is wrong with the file", () => {
    const context = testContext();

    const messageFor = (state: StateDocument): string => {
      context.writeState(state);

      return failureOf(context.store.load()).message;
    };

    expect(messageFor("{broken")).toBe(
      `pi-skills state at ${context.statePath} is not valid JSON. Fix the file, or remove it to reset all toggles.`,
    );
    expect(messageFor({ version: 9, overrides: {} })).toBe(
      `pi-skills state at ${context.statePath} is from a newer pi-skills (version 9; this reads up to 7). Update pi-skills, or remove the file to reset toggles.`,
    );
    expect(messageFor({ version: 7, repositories: {}, files: { "/skill": "sometimes" } })).toBe(
      `pi-skills state at ${context.statePath} has an invalid entry for /skill. Fix or remove that entry, or remove the file to reset all toggles.`,
    );
    expect(messageFor({ version: 6 })).toBe(
      `pi-skills state at ${context.statePath} does not have the expected structure. Fix the file, or remove it to reset all toggles.`,
    );
  });

  test.each<readonly [string, typeof Schema.JsonObject.Type, string]>([
    [
      "absolute file paths",
      { files: { "/x/SKILL.md": "enabled", "/x/./SKILL.md": "disabled" }, repositories: {} },
      "/x/./SKILL.md",
    ],
    [
      "repository keys",
      {
        files: {},
        repositories: { "/x/.git": { "a.md": "enabled" }, "/x/.git/": { "b.md": "disabled" } },
      },
      "/x/.git/",
    ],
    [
      "repository-relative paths",
      {
        files: {},
        repositories: { "/x/.git": { "AGENTS.md": "enabled", "AGENTS.md/": "disabled" } },
      },
      "AGENTS.md/",
    ],
  ])("reports duplicate %s after normalization instead of keeping one", (_kind, policy, key) => {
    const context = testContext();
    context.writeState({ version: 7, ...policy });
    const before = readFileSync(context.statePath, "utf8");

    const failure = failureOf(context.store.load());
    expect(failure).toBeInstanceOf(ToggleStateMalformed);
    expect(failure).toMatchObject({ entry: key });
    expect(failure.message).toContain(`has an invalid entry for ${key}.`);
    expect(failureOf(context.store.set(context.resourceFile("skill"), "disabled"))).toBeInstanceOf(
      ToggleStateMalformed,
    );
    expect(readFileSync(context.statePath, "utf8")).toBe(before);
  });

  test("surfaces unreadable state instead of treating it as empty", () => {
    const context = testContext();
    mkdirSync(context.statePath, { recursive: true });

    const loadFailure = failureOf(context.store.load());
    assert(loadFailure._tag === "ToggleStateUnavailable");
    expect(loadFailure).toMatchObject({
      operation: "load",
      code: "EISDIR",
    });
    expect(loadFailure.message).toBe(
      `Could not load pi-skills state at ${context.statePath}: the path is a folder, not a file. Move the folder away.`,
    );
    const updateFailure = failureOf(context.store.set(context.resourceFile("skill"), "disabled"));
    assert(updateFailure._tag === "ToggleStateUnavailable");
    expect(updateFailure).toMatchObject({
      operation: "update",
      code: "EISDIR",
    });
  });

  test("refuses a save while another session holds the lock and keeps both choices on retry", () => {
    const context = testContext();
    const first = context.resourceFile("a");
    const second = context.resourceFile("b");
    overrides(context.store.set(first, "disabled"));
    const before = readFileSync(context.statePath, "utf8");
    const release = lockSync(context.statePath, { realpath: false });

    const failure = failureOf(new ToggleStateFile(context.statePath).set(second, "disabled"));

    assert(failure._tag === "ToggleStateUnavailable");
    expect(failure).toMatchObject({ operation: "update", code: "ELOCKED" });
    expect(failure.message).toBe(
      `Could not update pi-skills state at ${context.statePath}: another Pi session is saving its /skills choices. Try again.`,
    );
    expect(readFileSync(context.statePath, "utf8")).toBe(before);
    release();
    expect([...overrides(context.store.set(second, "disabled"))]).toStrictEqual([
      [first, "disabled"],
      [second, "disabled"],
    ]);
  });

  test("keeps every choice when another process saves at the same time", async () => {
    const { resourceFile, statePath, store, writeState } = testContext();
    const ours = Array.from({ length: 100 }, (_, index) => resourceFile(`ours-${index}`));
    const theirs = Array.from({ length: 100 }, (_, index) => resourceFile(`theirs-${index}`));
    writeState({ version: 7, files: {}, repositories: {} });
    const other = spawn(process.execPath, ["--eval", OTHER_SESSION, statePath, ...theirs], {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 10_000,
    });
    const exited = once(other, "exit");
    await once(other.stdout, "data");

    for (const id of ours) {
      overrides(saveWhenFree(store, id));
    }

    await expect(exited).resolves.toStrictEqual([0, null]);
    expect(new Set(overrides(store.load()).keys())).toStrictEqual(new Set([...ours, ...theirs]));
  }, 15_000);

  test("propagates a bug instead of reporting it as a state failure", () => {
    const store = new ToggleStateFile(`${tmpdir()}/bad\0path.json`);

    expect(() => store.load()).toThrow(TypeError);
    expect(() => store.set(resourcePathId("/skill", "/"), "disabled")).toThrow(TypeError);
  });

  test("reports write failures for every user, root included, via a temporary file name over the 255-byte limit, and leaves no temporary files", () => {
    const context = testContext();
    const stateDirectory = join(context.directory, "state");
    const stateName = `${"s".repeat(230)}.json`;
    const temporarySuffix = `.${randomUUID()}.tmp`;
    expect(Buffer.byteLength(stateName)).toBeLessThanOrEqual(FILE_NAME_MAX_BYTES);
    expect(Buffer.byteLength(stateName + temporarySuffix)).toBeGreaterThan(FILE_NAME_MAX_BYTES);
    const statePath = join(stateDirectory, stateName);
    const store = new ToggleStateFile(statePath);

    const failure = failureOf(store.set(context.resourceFile("skill"), "disabled"));

    assert(failure._tag === "ToggleStateUnavailable");
    expect(failure).toMatchObject({
      operation: "update",
      code: "ENAMETOOLONG",
    });
    expect(readdirSync(stateDirectory)).toStrictEqual([]);
  });
});
