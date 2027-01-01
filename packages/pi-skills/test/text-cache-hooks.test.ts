import { createHash } from "node:crypto";
import fs, { existsSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { env } from "node:process";
import { describe, expect, test, vi } from "vitest";
import { workspace, writeFile, writeInstruction, writeSkill } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import type { FakeHost } from "./support/host.ts";
import { assistantMessage, skill, userMessage } from "./support/inputs.ts";

const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const completed = assistantMessage({
  provider: "p",
  model: "m",
  usage: {
    input: 1,
    output: 5,
    cacheRead: 2,
    cacheWrite: 4,
    totalTokens: 12,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

function observeAppends(scope: DisposableStack) {
  const append = vi.spyOn(fs, "appendFileSync").mockImplementation(() => undefined);
  scope.defer(() => {
    append.mockRestore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
  return append;
}

function finishUnusableUsage(host: FakeHost): void {
  const message = { role: "assistant", provider: "p", model: "m", usage: {} };
  host.handlers.message_end?.({ message }, { sessionManager: host.manager });
}

function debugRows(bytes: string): ReadonlyArray<unknown> {
  const lines = bytes.split("\n");
  expect(lines.pop()).toBe("");
  return lines.map((line) => JSON.parse(line) as unknown);
}

function fingerprintOf(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

describe("Registered cache diagnostics", () => {
  test("logs fingerprints of the outgoing options after both hidden resources are removed", () => {
    using fixture = workspace();
    const log = join(fixture.root, "cache.jsonl");
    env.PI_SKILLS_CACHE_DEBUG = log;
    const hiddenSkillPath = join(fixture.agentDir, "skills", "hidden", "SKILL.md");
    const keptSkillPath = join(fixture.agentDir, "skills", "kept", "SKILL.md");
    const hiddenSkill = skill(hiddenSkillPath, {
      description: "Hidden skill description",
      sourceInfo: { scope: "user" },
    });
    const keptSkill = skill(keptSkillPath, {
      description: "Kept skill description",
      sourceInfo: { scope: "user" },
    });
    const keptRules = writeInstruction(
      join(fixture.cwd, "AGENTS.md"),
      "# Kept rules\nKeep this body.\n",
    );
    const hiddenRules = writeInstruction(
      join(fixture.cwd, "CLAUDE.md"),
      "# Hidden rules\nDrop this body.\n",
    );
    writeFile(
      join(fixture.agentDir, "pi-skills.json"),
      JSON.stringify({
        version: 7,
        files: { [hiddenSkillPath]: "disabled", [hiddenRules.path]: "disabled" },
        repositories: {},
      }),
    );
    using hosts = fakeHosts();
    const host = hosts.create(fixture.cwd);
    host.start({ id: "fingerprint-session" });
    host.options.skills = [hiddenSkill, keptSkill];
    host.options.contextFiles = [keptRules, hiddenRules];
    using clock = vi.spyOn(performance, "now").mockReturnValue(1000);

    const { options, result } = host.prompt();
    expect(clock).toHaveBeenCalled();
    expect(options.skills).toStrictEqual([keptSkill]);
    expect(options.contextFiles).toStrictEqual([keptRules]);
    expect(result).toBeUndefined();

    const rows = debugRows(readFileSync(log, "utf8"));
    expect(rows).toMatchObject([
      {
        type: "run",
        sessionId: "fingerprint-session",
        epoch: "initial",
        durationMs: 0,
        skillsFingerprint: fingerprintOf(`${keptSkillPath}\nKept skill description`),
        contextFingerprint: fingerprintOf(`${keptRules.path}\n# Kept rules\nKeep this body.\n`),
      },
    ]);
    expect(rows[0]).not.toHaveProperty(
      "skillsFingerprint",
      fingerprintOf(
        `${hiddenSkillPath}\nHidden skill description\0${keptSkillPath}\nKept skill description`,
      ),
    );
    expect(rows[0]).not.toHaveProperty(
      "contextFingerprint",
      fingerprintOf(
        `${keptRules.path}\n# Kept rules\nKeep this body.\n\0${hiddenRules.path}\n# Hidden rules\nDrop this body.\n`,
      ),
    );
  });

  test.each([
    [
      "cache reads and writes",
      { input: 1, output: 5, cacheRead: 2, cacheWrite: 4, totalTokens: 12 },
      { input: 1, output: 5, cacheRead: 2, cacheWrite: 4, promptTokens: 7, cacheReadPercent: 28.6 },
    ],
    [
      "input but no cache reads",
      { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 9 },
      { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, promptTokens: 7, cacheReadPercent: 0 },
    ],
    [
      "only cache writes",
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 6, totalTokens: 6 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 6, promptTokens: 6, cacheReadPercent: 0 },
    ],
    [
      "all counters zero",
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, promptTokens: 0, cacheReadPercent: 0 },
    ],
  ] as const)("logs just the finished assistant turn with %s", (_case, usage, expected) => {
    using fixture = workspace();
    const log = join(fixture.root, "cache.jsonl");
    env.PI_SKILLS_CACHE_DEBUG = log;
    using hosts = fakeHosts();
    const host = hosts.create(fixture.cwd);
    host.start({ id: "usage-session" });
    host.record({ ...completed, usage: { ...completed.usage, ...usage } });
    expect(existsSync(log)).toBe(true);
    const bytes = readFileSync(log, "utf8");
    expect(debugRows(bytes)).toStrictEqual([
      {
        ts: expect.stringMatching(timestamp) as unknown,
        type: "usage",
        sessionId: "usage-session",
        model: "p/m",
        ...expected,
      },
    ]);
    host.record(userMessage("Please continue."));
    finishUnusableUsage(host);
    expect(readFileSync(log, "utf8")).toBe(bytes);
  });

  test.each(["input", "output", "cacheRead", "cacheWrite"] as const)(
    "omits usage with a non-finite %s counter without dropping the next turn",
    (counter) => {
      using fixture = workspace();
      const log = join(fixture.root, "cache.jsonl");
      env.PI_SKILLS_CACHE_DEBUG = log;
      using hosts = fakeHosts();
      const host = hosts.create(fixture.cwd);
      host.start({ id: "usage-session" });
      for (const value of [Number.NaN, Infinity, -Infinity]) {
        host.record({ ...completed, usage: { ...completed.usage, [counter]: value } });
      }
      host.record(completed);
      expect(debugRows(readFileSync(log, "utf8"))).toMatchObject([
        {
          type: "usage",
          input: 1,
          output: 5,
          cacheRead: 2,
          cacheWrite: 4,
          promptTokens: 7,
          cacheReadPercent: 28.6,
        },
      ]);
    },
  );

  test.each([
    [
      "two contributed skills",
      [".claude/skills/design/SKILL.md", ".codex/skills/review/SKILL.md"],
      2,
    ],
    ["no contributed skills", [], 0],
  ] as const)("logs one discovery record for %s", async (_case, paths, contributed) => {
    using fixture = workspace();
    const log = join(fixture.root, "cache.jsonl");
    env.PI_SKILLS_CACHE_DEBUG = log;
    for (const relative of paths) {
      writeSkill(join(fixture.cwd, relative));
    }
    using hosts = fakeHosts();
    const host = hosts.create(fixture.cwd);
    {
      using clock = vi.spyOn(performance, "now").mockReturnValue(1000);
      await host.boot({ id: "discovery-session" });
      expect(clock).toHaveBeenCalled();
    }
    expect(debugRows(readFileSync(log, "utf8"))).toStrictEqual([
      {
        ts: expect.stringMatching(timestamp) as unknown,
        type: "discover",
        cwd: fixture.cwd,
        contributed,
        durationMs: 0,
      },
    ]);
  });

  test("writes no log with debugging off and keeps discovery, prompt and message results unchanged", async () => {
    using fixture = workspace();
    const enabledLog = join(fixture.root, "enabled.jsonl");
    const legacyLog = join(fixture.root, "legacy.jsonl");
    const design = writeSkill(join(fixture.cwd, ".codex", "skills", "design", "SKILL.md"));
    env.PI_SKILL_TOGGLE_CACHE_DEBUG = legacyLog;

    const exercise = async (debugValue: string) => {
      env.PI_SKILLS_CACHE_DEBUG = debugValue;
      using hosts = fakeHosts();
      const host = hosts.create(fixture.cwd);
      const discovery = await host.boot({ id: "comparison-session" });
      host.options.skills = [design];
      const prompt = host.prompt();
      host.record(userMessage("Please continue."));
      host.record(completed);
      finishUnusableUsage(host);
      return {
        discovery,
        prompt,
        notices: host.notices,
        messages: host.entries
          .filter((entry) => entry.type === "message")
          .map(({ message }) => message),
      };
    };

    const enabled = await exercise(enabledLog);
    expect(enabled.discovery).toStrictEqual({
      skillPaths: [join(fixture.cwd, ".codex", "skills", "design", "SKILL.md")],
    });
    expect(enabled.prompt.options.skills).toStrictEqual([]);
    expect(enabled.prompt.result).toBeUndefined();
    expect(enabled.notices).toStrictEqual([]);
    const bytes = readFileSync(enabledLog, "utf8");
    expect(debugRows(bytes)).toMatchObject([
      { type: "discover", contributed: 1 },
      { type: "run", sessionId: "comparison-session", epoch: "initial", stateLoad: "ok" },
      { type: "usage", sessionId: "comparison-session", promptTokens: 7 },
    ]);

    using scope = new DisposableStack();
    const append = observeAppends(scope);
    const disabled = await exercise("0");
    expect(append).not.toHaveBeenCalled();
    expect(disabled).toStrictEqual(enabled);
    expect(readFileSync(enabledLog, "utf8")).toBe(bytes);
    expect(existsSync(legacyLog)).toBe(false);
    expect(existsSync(join(fixture.agentDir, "pi-skills-cache-debug.jsonl"))).toBe(false);
  });
});
