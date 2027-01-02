import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stderr, stdout } from "node:process";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { cacheDebugSink, runRecord, usageRecord } from "../cache-debug.ts";
import type { RunDiagnostics } from "../cache-debug.ts";
import { promptSnapshot } from "../prompt-epoch.ts";
import type { PromptResource } from "../prompt-view.ts";
import { resourcePathId } from "../resource-path.ts";
import { patchEnvironment, workspace, writeFile } from "./support/files.ts";
import {
  customMessage,
  promptOptions,
  skill,
  systemMessage,
  userMessage,
} from "./support/inputs.ts";

const discovery = { type: "discover", cwd: "/project", contributed: 1, durationMs: 1 } as const;

function debugEnvironment(current: string | undefined, legacy: string | undefined): void {
  const restore = patchEnvironment({
    PI_CODING_AGENT_DIR: "/agent",
    PI_SKILLS_CACHE_DEBUG: current,
    PI_SKILL_TOGGLE_CACHE_DEBUG: legacy,
  });
  onTestFinished(() => {
    restore[Symbol.dispose]();
  });
}

describe("Cache debug logging", () => {
  test.each([
    ["both variables unset", undefined, undefined],
    ["legacy zero", undefined, "0"],
    ["legacy empty", undefined, ""],
    ["current zero with legacy enabled", "0", "1"],
    ["current empty with legacy enabled", "", "1"],
  ])("does not create a sink for %s", (_case, current, legacy) => {
    debugEnvironment(current, legacy);
    const append = vi.fn<(path: string, bytes: string) => void>();
    expect(cacheDebugSink(undefined, append)).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
  });

  test.each([
    ["current one", "1", "/ignored.jsonl", "/agent/pi-skills-cache-debug.jsonl"],
    ["legacy one", undefined, "1", "/agent/pi-skills-cache-debug.jsonl"],
    ["current literal overrides legacy one", "/x", "1", "/x"],
    ["legacy literal", undefined, "/tmp/x.jsonl", "/tmp/x.jsonl"],
  ])("appends to the configured path for %s", (_case, current, legacy, path) => {
    debugEnvironment(current, legacy);
    const append = vi.fn<(path: string, bytes: string) => void>();
    const sink = cacheDebugSink(undefined, append);
    expect(append).not.toHaveBeenCalled();
    expect(sink?.(discovery)).toBe(true);
    expect(append.mock.calls).toStrictEqual([[path, expect.stringMatching(/\n$/u)]]);
  });

  test("appends newline-terminated discover records without replacing earlier bytes or writing to the console", () => {
    using fixture = workspace();
    const path = writeFile(
      join(fixture.root, "debug.jsonl"),
      '{"ts":"2000-01-01T00:00:00.000Z","type":"discover","cwd":"/old","contributed":2,"durationMs":3}\n',
    );
    using output = vi.spyOn(stdout, "write");
    using errors = vi.spyOn(stderr, "write");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2001-01-01T00:00:00.000Z"));
      const sink = cacheDebugSink(path);
      sink?.(discovery);
      const first = readFileSync(path, "utf8");
      vi.setSystemTime(new Date("2001-01-01T00:00:01.000Z"));
      sink?.({ ...discovery, contributed: 0 });
      const bytes = readFileSync(path, "utf8");
      expect(bytes.slice(0, first.length)).toBe(first);
      const rows = bytes.split("\n");
      expect(rows.pop()).toBe("");
      expect(rows.shift()).toBe(
        '{"ts":"2000-01-01T00:00:00.000Z","type":"discover","cwd":"/old","contributed":2,"durationMs":3}',
      );
      expect(rows.map((row) => JSON.parse(row) as unknown)).toStrictEqual([
        {
          ts: "2001-01-01T00:00:00.000Z",
          type: "discover",
          cwd: "/project",
          contributed: 1,
          durationMs: 1,
        },
        {
          ts: "2001-01-01T00:00:01.000Z",
          type: "discover",
          cwd: "/project",
          contributed: 0,
          durationMs: 1,
        },
      ]);
      expect(output).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("swallows an append error without writing to stdout or stderr", () => {
    using output = vi.spyOn(stdout, "write");
    using errors = vi.spyOn(stderr, "write");
    const append = vi.fn<(path: string, bytes: string) => void>(() => {
      throw new Error("disk full");
    });
    const sink = cacheDebugSink("/tmp/x.jsonl", append);
    expect(sink?.(discovery)).toBe(false);
    expect(append).toHaveBeenCalledExactlyOnceWith("/tmp/x.jsonl", expect.stringMatching(/\n$/u));
    expect(output).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });
});

function promptResource(
  path: string,
  kind: PromptResource["kind"],
  name: string,
  body: string,
): PromptResource {
  return { path, id: resourcePathId(path, "/project"), kind, name, body };
}

const alpha = promptResource("/alpha/SKILL.md", "skill", "alpha", "private alpha description");
const beta = promptResource("/beta/SKILL.md", "skill", "beta", "private beta description");
const rules = promptResource("/rules/AGENTS.md", "instruction", "Rules", "secret instruction body");
const betaSkill = skill("/beta/SKILL.md", { description: "private beta description" });
const rulesFile = { path: "/rules/AGENTS.md", content: "secret instruction body" };
const run: RunDiagnostics = {
  sessionId: "session-1",
  model: { provider: "p", id: "m" },
  snapshot: {
    epoch: "frozen",
    sections: {
      skills: "<skills><skill><location>/alpha/SKILL.md</location></skill></skills>",
      project_context:
        '<project_instructions path="/rules/AGENTS.md">secret instruction body</project_instructions>',
    },
    view: new Set([alpha.id, rules.id]),
    previousNote: undefined,
  },
  plan: {
    changes: { enabled: [beta], disabled: [alpha] },
    hidden: new Set([beta.id, alpha.id]),
    note: {
      customType: "skills",
      display: false,
      content: "Enable β 🪴",
      details: { version: 1, visible: [beta.id, rules.id] },
    },
  },
  resources: [alpha, beta, rules],
  desiredHidden: new Set([alpha.id]),
  options: promptOptions("/project", { skills: [betaSkill], contextFiles: [rulesFile] }),
  durationMs: 3,
};

const fingerprintPattern = /^[0-9a-f]{16}$/u;

function fingerprints(
  skills: NonNullable<RunDiagnostics["options"]["skills"]>,
  contextFiles: NonNullable<RunDiagnostics["options"]["contextFiles"]>,
) {
  const { skillsFingerprint, contextFingerprint } = runRecord({
    ...run,
    options: promptOptions("/project", { skills, contextFiles }),
  });
  return { skillsFingerprint, contextFingerprint };
}

describe("Run diagnostics", () => {
  test("reports the native view and note summary without carrying private bodies", () => {
    const record = runRecord(run);
    expect(record).toStrictEqual({
      type: "run",
      sessionId: "session-1",
      model: "p/m",
      epoch: "frozen",
      stateLoad: "ok",
      toggleResources: 3,
      desiredHidden: ["/alpha/SKILL.md"],
      promptHidden: ["/alpha/SKILL.md", "/beta/SKILL.md"],
      inPromptBefore: 2,
      note: { enabled: ["/beta/SKILL.md"], disabled: ["/alpha/SKILL.md"], chars: 11 },
      skillsFingerprint: expect.stringMatching(fingerprintPattern) as unknown,
      contextFingerprint: expect.stringMatching(fingerprintPattern) as unknown,
      durationMs: 3,
    });
    expect(JSON.stringify(record)).not.toMatch(
      /secret instruction body|private (?:alpha|beta) description/u,
    );
  });

  test.each([
    ["an earlier denial reduces visibility", run.snapshot.sections, [], 2],
    [
      "an earlier grant increases visibility",
      { skills: null, project_context: null },
      [beta.id, rules.id],
      0,
    ],
  ] as const)("counts native listings when %s", (_case, sections, visible, nativeCount) => {
    const snapshot = promptSnapshot(
      {
        messages: [systemMessage(sections), customMessage("skills", { version: 1, visible })],
        entries: [],
      },
      run.resources,
    );
    expect([...snapshot.view]).toStrictEqual(visible);
    expect(runRecord({ ...run, snapshot }).inPromptBefore).toBe(nativeCount);
  });

  test("sorts desired hidden IDs and both note lists independently of insertion order", () => {
    const gamma = promptResource("/gamma/SKILL.md", "skill", "gamma", "Fixture gamma");
    const record = runRecord({
      ...run,
      desiredHidden: new Set([rules.id, alpha.id]),
      plan: { ...run.plan, changes: { enabled: [gamma, beta], disabled: [rules, alpha] } },
    });
    expect(record.desiredHidden).toStrictEqual(["/alpha/SKILL.md", "/rules/AGENTS.md"]);
    expect(record.note).toStrictEqual({
      enabled: ["/beta/SKILL.md", "/gamma/SKILL.md"],
      disabled: ["/alpha/SKILL.md", "/rules/AGENTS.md"],
      chars: 11,
    });
  });

  test("represents missing model, state and note explicitly and treats missing arrays as empty", () => {
    const input = {
      ...run,
      model: undefined,
      desiredHidden: undefined,
      plan: { ...run.plan, note: undefined },
    };
    const record = runRecord({ ...input, options: promptOptions("/project") });
    expect(record).toStrictEqual({
      type: "run",
      sessionId: "session-1",
      model: null,
      epoch: "frozen",
      stateLoad: "failed",
      toggleResources: 3,
      desiredHidden: [],
      promptHidden: ["/alpha/SKILL.md", "/beta/SKILL.md"],
      inPromptBefore: 2,
      note: null,
      skillsFingerprint: expect.stringMatching(fingerprintPattern) as unknown,
      contextFingerprint: expect.stringMatching(fingerprintPattern) as unknown,
      durationMs: 3,
    });
    expect(
      runRecord({ ...input, options: promptOptions("/project", { skills: [], contextFiles: [] }) }),
    ).toStrictEqual(record);
  });

  test("fingerprints depend on ordered post-filter paths and bodies, not the native view", () => {
    const alphaSkill = skill("/alpha/SKILL.md", { description: "private alpha description" });
    const extraFile = { path: "/extra/AGENTS.md", content: "other private body" };
    const baseline = fingerprints([betaSkill], [rulesFile]);
    expect(fingerprints([{ ...betaSkill }], [{ ...rulesFile }])).toStrictEqual(baseline);
    expect(fingerprints([alphaSkill], [rulesFile]).skillsFingerprint).not.toBe(
      baseline.skillsFingerprint,
    );
    expect(
      fingerprints([{ ...betaSkill, filePath: "/other/SKILL.md" }], [rulesFile]).skillsFingerprint,
    ).not.toBe(baseline.skillsFingerprint);
    expect(
      fingerprints([{ ...betaSkill, description: "changed description" }], [rulesFile])
        .skillsFingerprint,
    ).not.toBe(baseline.skillsFingerprint);
    expect(
      fingerprints([betaSkill], [{ ...rulesFile, path: "/other/AGENTS.md" }]).contextFingerprint,
    ).not.toBe(baseline.contextFingerprint);
    expect(
      fingerprints([betaSkill], [{ ...rulesFile, content: "changed body" }]).contextFingerprint,
    ).not.toBe(baseline.contextFingerprint);
    const together = fingerprints([betaSkill, alphaSkill], [rulesFile, extraFile]);
    expect(together.contextFingerprint).toBe(
      createHash("sha256")
        .update(`${rulesFile.path}\n${rulesFile.content}\0${extraFile.path}\n${extraFile.content}`)
        .digest("hex")
        .slice(0, 16),
    );
    expect(
      fingerprints([alphaSkill, betaSkill], [extraFile, rulesFile]).skillsFingerprint,
    ).not.toBe(together.skillsFingerprint);
    expect(
      fingerprints([alphaSkill, betaSkill], [extraFile, rulesFile]).contextFingerprint,
    ).not.toBe(together.contextFingerprint);
  });
});

const assistant = { role: "assistant", provider: "p", model: "m" };
const usage = { input: 10, output: 5, cacheRead: 90, cacheWrite: 0 };

describe("Usage diagnostics", () => {
  test.each([
    ["cache reads", usage, 100, 90],
    ["cache writes and rounding", { input: 1, output: 20, cacheRead: 2, cacheWrite: 4 }, 7, 28.6],
    ["zero prompt tokens", { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 }, 0, 0],
  ] as const)(
    "accounts for %s in prompt totals",
    (_case, counters, promptTokens, cacheReadPercent) => {
      const message = { ...assistant, usage: counters };
      expect(usageRecord(message, "session-1")).toStrictEqual({
        type: "usage",
        sessionId: "session-1",
        model: "p/m",
        ...counters,
        promptTokens,
        cacheReadPercent,
      });
    },
  );

  test.each([
    ["user message", { ...assistant, ...userMessage("Hello"), usage }],
    ["missing provider", { role: "assistant", model: "m", usage }],
    ["missing model", { role: "assistant", provider: "p", usage }],
    ["missing usage", assistant],
    ["empty usage", { ...assistant, usage: {} }],
    ["missing input", { ...assistant, usage: { output: 5, cacheRead: 90, cacheWrite: 0 } }],
    ["missing output", { ...assistant, usage: { input: 10, cacheRead: 90, cacheWrite: 0 } }],
    ["string cache read", { ...assistant, usage: { ...usage, cacheRead: "90" } }],
    ["missing cache write", { ...assistant, usage: { input: 10, output: 5, cacheRead: 90 } }],
  ])("omits usage with %s", (_case, message) => {
    expect(usageRecord(message, "session-1")).toBeUndefined();
  });
});
