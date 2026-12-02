import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { cacheDebugSink, runRecord, usageRecord } from "../cache-debug";
import { planPrompt, promptSnapshot } from "../prompt-epoch";
import { isInPrompt, promptResources, skillReader } from "../prompt-view";
import type { PromptResource, SkillReader } from "../prompt-view";
import { resourcePathId } from "../resource-path";
import { noteView, toggleNote } from "../toggle-note";

const cwd = "/work";
const TOGGLE_NOTE_TYPE = "skills";

const REVERT_NOTE = [
  "The user changed /skills. This note supersedes earlier /skills notes.",
  "The system prompt's skills and project instructions apply as listed.",
].join("\n");

const skillA: PromptResource = {
  id: resourcePathId("/s/a & <b>/SKILL.md", cwd),
  kind: "skill",
  path: "/s/a & <b>/SKILL.md",
  name: "alpha",
  body: 'Alpha\'s "skill"',
};

const skillB: PromptResource = {
  id: resourcePathId("/s/b/SKILL.md", cwd),
  kind: "skill",
  path: "/s/b/SKILL.md",
  name: "beta",
  body: "Beta",
};

const rules: PromptResource = {
  id: resourcePathId("/work/AGENTS.md", cwd),
  kind: "instruction",
  path: "/work/AGENTS.md",
  name: "/work/AGENTS.md",
  body: "Be careful",
};

const resources = [skillA, skillB, rules];

function skill(resource: PromptResource): Skill {
  return {
    name: resource.name,
    description: resource.body,
    filePath: resource.path,
    baseDir: "/s",
    sourceInfo: { path: resource.path, source: "local", scope: "user", origin: "top-level" },
    disableModelInvocation: false,
  };
}

type FixtureSections = { skills: string; project_context?: string };

function head(skills: ReadonlyArray<PromptResource>, withRules = true) {
  const sections: FixtureSections = {
    skills: formatSkillsForPrompt(skills.map((resource) => skill(resource))).trim(),
  };

  if (withRules) {
    sections.project_context = `<project_instructions path="${rules.path}">\nx\n</project_instructions>`;
  }

  return { role: "system", content: "", sections, timestamp: 1 };
}

const assistant = { role: "assistant", provider: "p", model: "m" };
const model = { provider: "p", id: "m" };
const badNote = { role: "custom", customType: TOGGLE_NOTE_TYPE, details: 1 };
const otherNote = { role: "custom", customType: "other", details: {} };

function usageOf(input: number, cacheRead: number) {
  const message = {
    ...assistant,
    usage: { input, output: 5, cacheRead, cacheWrite: 0 },
  };

  return message;
}

type Item = { readonly role: string };

const switchTo = (provider: string, modelId: string) => ({
  role: "model_change",
  provider,
  modelId,
});

const entryOf = (item: Item) => ({
  sourceEntry:
    item.role === "model_change"
      ? { ...item, type: "model_change" }
      : { type: "message", message: item },
});

const snap = (items: ReadonlyArray<Item>) =>
  promptSnapshot(
    {
      messages: items.filter(({ role }) => role !== "model_change"),
      entries: items.map((item) => entryOf(item)),
    },
    resources,
  );

const view = (messages: ReadonlyArray<{ role: string }>) => [
  ...promptSnapshot({ messages, entries: [] }, resources).view,
];

const frozen = (messages: ReadonlyArray<{ role: string }>, hidden?: ReadonlyArray<string>) =>
  planPrompt({
    ...snap(messages),
    resources,
    reader: "read",
    desiredHidden:
      hidden === undefined ? undefined : new Set(hidden.map((id) => resourcePathId(id, cwd))),
  });

const note = (visible: ReadonlyArray<string>) => ({
  role: "custom",
  customType: TOGGLE_NOTE_TYPE,
  details: { version: 1, visible },
});

const legacyNote = (visible: ReadonlyArray<string>) => ({
  ...note(visible),
  customType: "pi-skill-toggle",
});

describe("prompt view", () => {
  test("escapes like Pi and detects skills with special characters", () => {
    const quoted = { ...skillB, path: `/s/&<>"'/SKILL.md` };
    expect(
      isInPrompt({ skills: "<location>/s/&amp;&lt;&gt;&quot;&apos;/SKILL.md</location>" }, quoted),
    ).toBe(true);
    expect(isInPrompt({ skills: `<location>${quoted.path}</location>` }, quoted)).toBe(false);
    expect(isInPrompt(head([quoted]).sections, quoted)).toBe(true);
    const sections = head([skillA]).sections;
    expect(isInPrompt(sections, skillA)).toBe(true);
    expect(isInPrompt(sections, skillB)).toBe(false);
    expect(isInPrompt(sections, rules)).toBe(true);
    expect(isInPrompt({}, rules)).toBe(false);
  });

  test("pairs only editable resources, once each", () => {
    const listed = promptResources(
      {
        cwd,
        skills: [skill(skillA), skill(skillA), skill(skillB)],
        contextFiles: [{ path: rules.path, content: "c" }],
      },
      [
        { id: skillA.id, editability: "editable" },
        { id: skillB.id, editability: "manual-only" },
        { id: rules.id, editability: "editable" },
      ],
    );

    expect(listed.map(({ id }) => id)).toStrictEqual([rules.id, skillA.id]);
  });
});

describe("epoch and model view", () => {
  test("initial without a system message, frozen after, model-change after a switch", () => {
    expect(snap([]).epoch).toBe("initial");
    expect(snap([head([skillA]), assistant]).epoch).toBe("frozen");
    expect(snap([head([skillA])]).epoch).toBe("frozen");
    expect(snap([head([skillA]), assistant, switchTo("p", "other")]).epoch).toBe("model-change");
    expect(
      snap([head([skillA]), assistant, switchTo("p", "other"), switchTo("p", "m")]).epoch,
    ).toBe("frozen");
  });

  test("resume restoring the same model stays frozen", () => {
    expect(snap([switchTo("p", "m"), head([skillA]), assistant]).epoch).toBe("frozen");
    expect(snap([head([skillA]), assistant, switchTo("p", "m")]).epoch).toBe("frozen");
    expect(snap([head([skillA]), { role: "assistant" }, switchTo("q", "m")]).epoch).toBe("frozen");
  });

  test("reads the compaction checkpoint at index 0 and kept entries", () => {
    const checkpoint = { sourceEntry: { type: "compaction" } };
    const messages = [head([skillA]), { role: "compactionSummary" }, assistant];

    const epoch = (entries: ReadonlyArray<{ sourceEntry: { type: string } }>) =>
      promptSnapshot({ messages, entries }, resources).epoch;

    expect(epoch([checkpoint, entryOf(assistant)])).toBe("frozen");
    expect(epoch([checkpoint, entryOf(assistant), entryOf(switchTo("q", "m"))])).toBe(
      "model-change",
    );
    expect(
      epoch([
        entryOf(switchTo("q", "m")),
        checkpoint,
        entryOf(assistant),
        entryOf(switchTo("q", "m")),
      ]),
    ).toBe("frozen");
    expect(epoch([checkpoint, entryOf(switchTo("q", "m"))])).toBe("frozen");
  });

  test("a note before a single-section patch still decides the other section", () => {
    const patch = {
      role: "system",
      content: "",
      sections: { skills: head([skillA, skillB]).sections.skills },
    };

    expect(view([head([skillA]), note([skillA.id]), patch])).toStrictEqual([skillA.id, skillB.id]);
  });

  test("frozen hides manual-only skills but never a skill the prompt lists", () => {
    const manual = resourcePathId("/s/manual/SKILL.md", cwd);
    const plan = frozen([head([skillA]), assistant], [manual, skillA.id]);
    expect([...plan.hidden].toSorted()).toStrictEqual([manual, skillB.id].toSorted());
  });

  test("folds head, patches, notes, and a later patch over a note", () => {
    const patch = {
      role: "system",
      content: "",
      sections: { skills: head([skillB]).sections.skills },
    };

    expect(view([head([skillA])])).toStrictEqual([skillA.id, rules.id]);
    expect(view([head([skillA]), patch])).toStrictEqual([skillB.id, rules.id]);
    expect(view([head([skillA]), note([skillB.id])])).toStrictEqual([skillB.id]);
    expect(view([head([skillA]), legacyNote([skillB.id])])).toStrictEqual([skillB.id]);
    expect(view([head([skillA]), note([skillB.id]), patch])).toStrictEqual([skillB.id]);
    expect(view([head([skillA]), badNote])).toStrictEqual([skillA.id, rules.id]);
    expect(noteView(otherNote)).toBeUndefined();
  });
});

describe("planPrompt", () => {
  test("a state failure in a frozen epoch changes nothing", () => {
    const plan = frozen([head([skillA]), assistant]);
    expect([...plan.hidden]).toStrictEqual([skillB.id]);
    expect(plan.note).toBeUndefined();
    expect([...frozen([]).hidden]).toStrictEqual([]);
  });

  test("a model change applies the state and needs no note for patched sections", () => {
    const plan = planPrompt({
      ...snap([head([skillA]), note([skillA.id]), assistant, switchTo("q", "m")]),
      resources,
      reader: "read",
      desiredHidden: new Set([skillA.id]),
    });

    expect([...plan.hidden]).toStrictEqual([skillA.id]);
    expect(plan.note?.details.visible).toStrictEqual([skillB.id, rules.id].toSorted());
    expect(plan.note?.content).toBe(REVERT_NOTE);
  });

  test("renders enabled instructions with their content", () => {
    const enabled = toggleNote({
      resources,
      view: new Set(),
      desired: new Set([rules.id]),
      changes: { enabled: [rules], disabled: [] },
      reader: "read",
    });
    expect(enabled?.content).toContain(
      `<project_instructions path="${rules.path}">\nBe careful\n</project_instructions>`,
    );
  });
});

const ids = (paths: ReadonlyArray<string>) => new Set(paths.map((id) => resourcePathId(id, cwd)));

const planFor = (
  messages: ReadonlyArray<Item>,
  hidden: ReadonlyArray<string>,
  reader: SkillReader = "read",
) => planPrompt({ ...snap(messages), resources, reader, desiredHidden: ids(hidden) });

describe("standalone toggle notes", () => {
  test("a second note restates the first one's changes", () => {
    const first = planFor([head([skillA, skillB]), assistant], [skillA.id]).note;
    expect(first?.content).toContain(
      "Disabled skills (do not load unless the user invokes /skill:<name>): alpha",
    );
    const firstMessage = { role: "custom", customType: TOGGLE_NOTE_TYPE, details: first?.details };

    const second = planFor([head([skillA, skillB]), firstMessage, assistant], [skillA.id, rules.id])
      .note?.content;

    expect(second).toBe(
      [
        "The user changed /skills. This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.",
        "Disabled skills (do not load unless the user invokes /skill:<name>): alpha",
        `Disabled instructions (disregard): ${rules.path}`,
      ].join("\n"),
    );
  });

  test("picks the reader like Pi", () => {
    expect(skillReader({})).toBe("read");
    expect(skillReader({ selectedTools: ["bash", "edit"] })).toBe("bash");
    expect(skillReader({ selectedTools: ["read", "bash"], hiddenTools: ["read"] })).toBe("bash");
    expect(skillReader({ selectedTools: ["read"], hiddenTools: ["read"] })).toBe("indirect");
    expect(skillReader({ selectedTools: ["edit"] })).toBe("indirect");
  });

  test("renders identical text for identical choices", () => {
    const messages = [head([skillA]), assistant];
    const once = planFor(messages, [skillA.id]).note;
    expect(once).toStrictEqual(planFor(messages, [skillA.id]).note);
    const content = String(once?.content);
    expect(content.indexOf("Disabled skills (")).toBeGreaterThan(0);
    expect(content.indexOf("Disabled skills (")).toBeLessThan(content.indexOf("Enabled skills:"));
    expect(content).toContain("<name>beta</name>");
    expect(content).not.toContain("Enabled instructions:");
  });
});

function debugTarget(value: string): ReadonlyArray<string> {
  const paths: Array<string> = [];
  cacheDebugSink(value, (path) => {
    paths.push(path);
  })?.({ type: "discover", contributed: 0, cwd: "/project", durationMs: 0 });

  return paths;
}

describe("cache debug", () => {
  test("resolves the target from the environment value", () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", "/agent");

    try {
      expect(cacheDebugSink("")).toBeUndefined();
      expect(cacheDebugSink("0")).toBeUndefined();
      expect(debugTarget("1")).toStrictEqual(["/agent/pi-skills-cache-debug.jsonl"]);
      expect(debugTarget("/tmp/x.jsonl")).toStrictEqual(["/tmp/x.jsonl"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("appends JSONL, never prints to Pi's TUI on stdout or stderr, and never throws on write failure", () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-skills-debug-"));
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");

    try {
      const path = join(directory, "log.jsonl");
      cacheDebugSink(path)?.({ type: "discover", contributed: 1, cwd: "/project", durationMs: 1 });
      expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
        type: "discover",
        contributed: 1,
      });

      const failing = cacheDebugSink(path, () => {
        throw new Error("disk full");
      });

      expect(() =>
        failing?.({ type: "discover", contributed: 0, cwd: "/project", durationMs: 1 }),
      ).not.toThrow();
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a run record names file paths but never includes file contents", () => {
    const messages = [head([skillA]), assistant];
    const snapshot = snap(messages);
    const plan = planPrompt({ ...snapshot, resources, desiredHidden: undefined, reader: "read" });
    const secret = "secret instruction body";

    const record = JSON.stringify(
      runRecord({
        sessionId: "s",
        model,
        snapshot,
        plan,
        resources,
        desiredHidden: new Set([rules.id]),
        options: {
          cwd,
          skills: [skill(skillA)],
          contextFiles: [{ path: rules.path, content: secret }],
        },
        durationMs: 1,
      }),
    );

    expect(record).toContain(rules.id);
    expect(record).not.toContain(secret);
  });

  test("builds run and usage records", () => {
    const messages = [head([skillA]), assistant];
    const snapshot = snap(messages);
    const desiredHidden = new Set([skillA.id]);
    const plan = planPrompt({ ...snapshot, resources, desiredHidden, reader: "read" });

    const record = runRecord({
      sessionId: "s",
      model,
      snapshot,
      plan,
      resources,
      desiredHidden,
      options: { cwd, skills: [skill(skillA)], contextFiles: [] },
      durationMs: 1,
    });

    expect(record).toMatchObject({
      type: "run",
      model: "p/m",
      epoch: "frozen",
      stateLoad: "ok",
      inPromptBefore: 2,
      note: { enabled: [skillB.id], disabled: [skillA.id] },
    });
    expect(
      runRecord({
        sessionId: "s",
        model: undefined,
        snapshot,
        plan: { ...plan, note: undefined },
        resources,
        desiredHidden: undefined,
        options: { cwd },
        durationMs: 0,
      }),
    ).toMatchObject({ model: null, stateLoad: "failed", note: null });
    const withSkills = (skills: ReadonlyArray<Skill>) =>
      runRecord({
        sessionId: "s",
        model: undefined,
        snapshot,
        plan,
        resources,
        desiredHidden: undefined,
        options: { cwd, skills: [...skills], contextFiles: [] },
        durationMs: 0,
      });
    const one = withSkills([skill(skillA)]);
    expect(one.contextFingerprint).toBe("e3b0c44298fc1c14");
    expect(one.skillsFingerprint).toMatch(/^[0-9a-f]{16}$/u);
    expect(one.skillsFingerprint).toBe(withSkills([skill(skillA)]).skillsFingerprint);
    expect(one.skillsFingerprint).not.toBe(withSkills([skill(skillB)]).skillsFingerprint);
    expect(usageRecord(usageOf(10, 90), "s")).toMatchObject({
      type: "usage",
      promptTokens: 100,
      cacheReadPercent: 90,
    });
    expect(usageRecord(usageOf(0, 0), "s")).toMatchObject({ cacheReadPercent: 0 });
    expect(usageRecord({ role: "user" }, "s")).toBeUndefined();
  });
});
