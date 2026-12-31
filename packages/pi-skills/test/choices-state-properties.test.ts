import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { generators as gs } from "@hegeldev/hegel";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { resourcePathId } from "../resource-path.ts";
import type { ToggleValue } from "../resources.ts";
import { ToggleStateFile } from "../state.ts";
import type { ToggleStateError, ToggleStateResult } from "../state.ts";
import { mainCheckout, workspace, writeFile } from "./support/files.ts";

const choice = gs.sampledFrom(["enabled", "disabled"] as const);
const operation = gs.sampledFrom([
  "enabled",
  "disabled",
  "default",
  "remove",
  "restore",
  "probe",
] as const);
type Operation = typeof operation extends gs.Generator<infer T> ? T : never;
type Slot = { readonly path: string; readonly relative?: string };

class History {
  private readonly saved = new Map<Slot, ToggleValue>();
  private readonly missing = new Set<Slot>();
  private readonly store: ToggleStateFile;

  constructor(
    private readonly path: string,
    private readonly common: string,
    private readonly slots: ReadonlyArray<Slot>,
  ) {
    this.store = new ToggleStateFile(path);
  }

  apply(slot: Slot, action: Operation): void {
    switch (action) {
      case "remove": {
        this.missing.add(slot);
        rmSync(slot.path, { force: true });
        break;
      }
      case "restore": {
        this.missing.delete(slot);
        writeFile(slot.path, "restored");
        break;
      }
      case "probe": {
        this.commit(slot, "enabled");
        this.commit(slot, "default");
        break;
      }
      case "enabled":
      case "disabled":
      case "default": {
        this.commit(slot, action);
      }
    }
    this.expectBothLoads();
  }

  expectBothLoads(): void {
    const expected = this.expected();
    deepStrictEqual(Result.getOrThrow(this.store.load()), expected);
    deepStrictEqual(Result.getOrThrow(new ToggleStateFile(this.path).load()), expected);
  }

  private expected() {
    const files = new Map<string, ToggleValue>();
    const entries = new Map<string, ToggleValue>();
    for (const slot of this.slots) {
      const value = this.saved.get(slot);
      if (value !== undefined) {
        if (slot.relative === undefined) {
          files.set(slot.path, value);
        } else {
          entries.set(slot.relative, value);
        }
      }
    }
    const repositories = new Map(entries.size === 0 ? [] : [[this.common, entries]]);
    return { files, repositories };
  }

  private commit(slot: Slot, value: ToggleValue | "default"): void {
    for (const gone of this.missing) {
      if (gone.relative === undefined) {
        this.saved.delete(gone);
      }
    }
    if (value === "default") {
      this.saved.delete(slot);
    } else {
      this.saved.set(slot, value);
    }
    const expected = this.expected();
    deepStrictEqual(
      Result.getOrThrow(this.store.set(resourcePathId(slot.path, "/"), value)),
      expected,
    );
    const canonical = {
      version: 7,
      files: Object.fromEntries(expected.files),
      repositories: Object.fromEntries(
        [...expected.repositories].map(([repo, entries]) => [repo, Object.fromEntries(entries)]),
      ),
    };
    strictEqual(readFileSync(this.path, "utf8"), `${JSON.stringify(canonical, null, 2)}\n`);
  }
}

const entryKey = gs.oneOf(
  gs.text({ maxSize: 8 }),
  gs.sampledFrom([
    "__proto__",
    "constructor",
    "prototype",
    "/__proto__",
    "/a//b",
    "/a/../b",
    "/",
    "rel",
    "",
    "\0",
    "x/",
    "./x",
    "a/./b",
    "a//b",
    "../x",
    "..",
    "/abs",
    "files",
    "repositories",
    "version",
  ]),
);

type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };
const noise = gs.recursive<Json>(
  gs.oneOf<Json>(
    gs.just(null),
    gs.booleans(),
    gs.integers({ minValue: -20, maxValue: 20 }),
    gs.text({ maxSize: 8 }),
  ),
  (children) =>
    gs.oneOf<Json>(
      gs.arrays(children, { maxSize: 4 }),
      gs
        .arrays(gs.tuples(entryKey, children), { maxSize: 4 })
        .map((entries) => Object.fromEntries<Json>(entries)),
    ),
  { maxLeaves: 8, maxDepth: 3 },
);

function expectTypedFailure(error: ToggleStateError): void {
  expect(error).toBeInstanceOf(Error);
  expect([
    "ToggleStateInvalidJson",
    "ToggleStateMalformed",
    "ToggleStateTooNew",
    "ToggleStateUnavailable",
  ]).toContain(error._tag);
}

function expectWellFormedResult(result: ToggleStateResult): void {
  if (Result.isFailure(result)) {
    expectTypedFailure(result.failure);
    return;
  }
  expect(result.success.files).toBeInstanceOf(Map);
  expect(result.success.repositories).toBeInstanceOf(Map);
  for (const [key, value] of result.success.files) {
    expect(isAbsolute(key)).toBe(true);
    expect(key).toBe(resolve(key));
    expect(key).not.toContain("\0");
    expect(["enabled", "disabled"]).toContain(value);
  }
  for (const [key, entries] of result.success.repositories) {
    expect(isAbsolute(key)).toBe(true);
    expect(key).toBe(resolve(key));
    expect(key).not.toContain("\0");
    expect(entries).toBeInstanceOf(Map);
    for (const [relative, value] of entries) {
      expect(relative).not.toContain("\0");
      expect(relative.split("/")).not.toContain("");
      expect(relative.split("/")).not.toContain(".");
      expect(relative.split("/")).not.toContain("..");
      expect(["enabled", "disabled"]).toContain(value);
    }
  }
}

describe("Saved choices across generated inputs", () => {
  test("matches a four-slot model through mixed edits, file removals, restorations and probes", () => {
    assertHegel(propertySettings(16), (tc) => {
      const keys = gs.sampledFrom([0, 1, 2, 3] as const);
      const actions = tc.draw(gs.arrays(gs.tuples(keys, operation), { maxSize: 14 }), "history");
      using w = workspace();
      const common = mainCheckout(w.cwd);
      const slots = [
        { path: writeFile(join(w.root, "a", "SKILL.md"), "a") },
        { path: writeFile(join(w.root, "b", "SKILL.md"), "b") },
        { path: writeFile(join(w.cwd, "a", "SKILL.md"), "a"), relative: "a/SKILL.md" },
        { path: writeFile(join(w.cwd, "b", "SKILL.md"), "b"), relative: "b/SKILL.md" },
      ] as const;
      const history = new History(join(w.agentDir, "pi-skills.json"), common, slots);
      history.expectBothLoads();
      for (const [index, action] of actions) {
        history.apply(slots[index], action);
      }
    });
  });

  test("returns typed errors or normalized maps for raw text and recursively shaped documents", () => {
    using w = workspace();
    const path = join(w.agentDir, "pi-skills.json");
    const store = new ToggleStateFile(path);
    const load = (raw: string) => storeLoad(store, path, raw);
    assertHegel(propertySettings(16), (tc) => {
      const raw = tc.draw(gs.text({ maxSize: 40 }), "raw state");
      const arbitrary = tc.draw(noise, "recursive JSON");
      const version = tc.draw(gs.sampledFrom([3, 4, 5, 6, 7, 7.5, 8, "7", null]), "version");
      const field = tc.draw(
        gs.sampledFrom(["files", "repositories", "resources", "overrides"]),
        "field",
      );
      const payload = tc.draw(
        gs.oneOf(
          noise,
          gs
            .arrays(gs.tuples(entryKey, noise), { maxSize: 4 })
            .map((entries) => Object.fromEntries<Json>(entries)),
        ),
        "entry noise",
      );
      const n = tc.draw(gs.integers({ minValue: 0, maxValue: 999 }), "path number");
      const fileChoice = tc.draw(choice, "absolute choice");
      const repoChoice = tc.draw(choice, "repository choice");
      const goodKey = tc.draw(
        gs.sampledFrom(["AGENTS.md", "web/AGENTS.md", "café/SKILL.md"]),
        "relative key",
      );
      const badKey = tc.draw(
        gs.sampledFrom(["a/./b", "a//b", "../x", "..", "/abs", "./x", "", "x\0"]),
        "bad relative key",
      );
      for (const bytes of [
        raw,
        JSON.stringify(arbitrary),
        JSON.stringify({ version, files: {}, repositories: {}, [field]: payload }),
      ]) {
        expectWellFormedResult(load(bytes));
      }
      const global = `/global-${n}.md`;
      const common = `/repo-${n}/.git`;
      const valid = {
        version: 7,
        files: { [global]: fileChoice },
        repositories: { [common]: { [goodKey]: repoChoice } },
      };
      expect(Result.getOrThrow(load(JSON.stringify(valid)))).toStrictEqual({
        files: new Map([[global, fileChoice]]),
        repositories: new Map([[common, new Map([[goodKey, repoChoice]])]]),
      });
      const nearMiss = { ...valid, repositories: { [common]: { [badKey]: repoChoice } } };
      expect(load(JSON.stringify(nearMiss))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ToggleStateMalformed", entry: badKey, path },
      });
    });
  });
});

function storeLoad(store: ToggleStateFile, path: string, raw: string) {
  writeFile(path, raw);
  return store.load();
}
