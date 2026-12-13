import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Result } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cacheDebugSink } from "../cache-debug";
import { resourcePathId } from "../resource-path";
import { ToggleStateFile } from "../state";
import type { ToggleStateResult } from "../state";
import { noteView, toggleNote } from "../toggle-note";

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

function debugTarget(env: Readonly<Record<string, string | undefined>>): string | undefined {
  vi.stubEnv("PI_CODING_AGENT_DIR", "/agent");
  vi.stubEnv("PI_SKILLS_CACHE_DEBUG", env.PI_SKILLS_CACHE_DEBUG);
  vi.stubEnv("PI_SKILL_TOGGLE_CACHE_DEBUG", env.PI_SKILL_TOGGLE_CACHE_DEBUG);
  let target: string | undefined;
  const sink = cacheDebugSink(undefined, (path) => {
    target = path;
  });
  sink?.({ type: "discover", cwd: "/project", contributed: 0, durationMs: 0 });

  return target;
}

describe("renamed names", () => {
  afterEach(() => {
    vi.unstubAllEnvs();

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
      const resource = {
        id: resourcePathId("/a", "/"),
        kind: "skill" as const,
        path: "/a",
        name: "a",
        body: "",
      };
      expect(
        toggleNote({
          resources: [resource],
          view: new Set([resource.id]),
          desired: new Set(),
          changes: { enabled: [], disabled: [resource] },
          reader: "read",
        })?.customType,
      ).toBe("skills");
      expect(noteView(noteMessage("skills"))).toStrictEqual(new Set(["/a"]));
      expect(noteView(noteMessage("pi-skill-toggle"))).toStrictEqual(new Set(["/a"]));
      expect(noteView(noteMessage("pi-skills"))).toBeUndefined();
    });
  });

  describe("cache debug variable rename", () => {
    test("PI_SKILLS_CACHE_DEBUG wins and the old name is the fallback", () => {
      expect(debugTarget({})).toBeUndefined();
      expect(debugTarget({ PI_SKILL_TOGGLE_CACHE_DEBUG: "1" })).toBe(
        "/agent/pi-skills-cache-debug.jsonl",
      );
      expect(debugTarget({ PI_SKILLS_CACHE_DEBUG: "/x", PI_SKILL_TOGGLE_CACHE_DEBUG: "1" })).toBe(
        "/x",
      );
      expect(
        debugTarget({ PI_SKILLS_CACHE_DEBUG: "0", PI_SKILL_TOGGLE_CACHE_DEBUG: "1" }),
      ).toBeUndefined();
    });
  });
});
