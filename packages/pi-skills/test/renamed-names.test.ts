import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cacheDebugSink } from "../cache-debug";
import { resourcePathId } from "../resource-path";
import { ToggleStateFile } from "../state";
import type { ToggleStateResult } from "../state";
import { noteView } from "../toggle-note";

type DebugEnv = {
  readonly PI_SKILLS_CACHE_DEBUG?: string;
  readonly PI_SKILL_TOGGLE_CACHE_DEBUG?: string;
};

function debugTarget(env: DebugEnv): ReadonlyArray<string> {
  vi.stubEnv("PI_SKILLS_CACHE_DEBUG", env.PI_SKILLS_CACHE_DEBUG);
  vi.stubEnv("PI_SKILL_TOGGLE_CACHE_DEBUG", env.PI_SKILL_TOGGLE_CACHE_DEBUG);
  const paths: Array<string> = [];

  try {
    cacheDebugSink(undefined, (path) => {
      paths.push(path);
    })?.({ type: "discover", contributed: 0, cwd: "/project", durationMs: 0 });
  } finally {
    vi.unstubAllEnvs();
  }

  return paths;
}

const directories: Array<string> = [];

function writeState(path: string, overrides: Readonly<Record<string, string>>): string {
  const text = `${JSON.stringify({ version: 7, files: overrides, repositories: {} }, null, 2)}\n`;
  writeFileSync(path, text);

  return text;
}

function noteMessage(customType: string) {
  const value = { role: "custom", customType, details: { version: 1, visible: ["/a"] } };

  return value;
}

function agentDirectory() {
  const directory = mkdtempSync(join(tmpdir(), "pi-skills-rename-"));
  directories.push(directory);
  const current = join(directory, "pi-skills.json");
  const legacy = join(directory, "pi-skill-toggle.json");

  const resource = (name: string) => {
    mkdirSync(join(directory, "skills", name), { recursive: true });
    const path = join(directory, "skills", name, "SKILL.md");
    writeFileSync(path, name);

    return resourcePathId(path, directory);
  };

  return { directory, current, legacy, resource, store: new ToggleStateFile(current) };
}

function loaded(result: ToggleStateResult): Record<string, string> {
  if (Result.isFailure(result)) {
    throw result.failure;
  }

  return Object.fromEntries(result.success.files);
}

describe("renamed names", () => {
  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe("state file rename", () => {
    test("only the old file: it is read, and the next save creates the new file and leaves the old one", () => {
      const agent = agentDirectory();
      const kept = agent.resource("kept");
      const added = agent.resource("added");
      const legacyText = writeState(agent.legacy, { [kept]: "disabled" });

      expect(loaded(agent.store.load())).toStrictEqual({ [kept]: "disabled" });
      expect(existsSync(agent.current)).toBe(false);

      expect(loaded(agent.store.set(added, "enabled"))).toStrictEqual({
        [kept]: "disabled",
        [added]: "enabled",
      });
      expect(readFileSync(agent.legacy, "utf8")).toBe(legacyText);
      expect(JSON.parse(readFileSync(agent.current, "utf8"))).toMatchObject({
        files: { [kept]: "disabled", [added]: "enabled" },
      });
      expect(loaded(new ToggleStateFile(agent.current).load())).toStrictEqual({
        [kept]: "disabled",
        [added]: "enabled",
      });
    });
  });

  describe("toggle note type rename", () => {
    test("notes use the new type and old notes are still recognised", () => {
      expect(noteView(noteMessage("skills"))).toStrictEqual(new Set(["/a"]));
      expect(noteView(noteMessage("pi-skill-toggle"))).toStrictEqual(new Set(["/a"]));
      expect(noteView(noteMessage("pi-skills"))).toBeUndefined();
    });
  });

  describe("cache debug variable rename", () => {
    test("PI_SKILLS_CACHE_DEBUG wins and the old name is the fallback", () => {
      expect(debugTarget({})).toStrictEqual([]);
      expect(debugTarget({ PI_SKILL_TOGGLE_CACHE_DEBUG: "/old" })).toStrictEqual(["/old"]);
      expect(
        debugTarget({ PI_SKILLS_CACHE_DEBUG: "/x", PI_SKILL_TOGGLE_CACHE_DEBUG: "/old" }),
      ).toStrictEqual(["/x"]);
      expect(
        debugTarget({ PI_SKILLS_CACHE_DEBUG: "0", PI_SKILL_TOGGLE_CACHE_DEBUG: "/old" }),
      ).toStrictEqual([]);
      expect(
        debugTarget({ PI_SKILLS_CACHE_DEBUG: "", PI_SKILL_TOGGLE_CACHE_DEBUG: "/old" }),
      ).toStrictEqual([]);
    });
  });
});
