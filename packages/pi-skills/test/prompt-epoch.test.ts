import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { assert, describe, expect, test, vi } from "vitest";
import { cacheDebugSink, runRecord, usageRecord } from "../cache-debug";
import { planPrompt, promptSnapshot } from "../prompt-epoch";
import { isInPrompt, promptResources, skillReader } from "../prompt-view";
import type { PromptResource } from "../prompt-view";
import { resourcePathId } from "../resource-path";
import { noteView, toggleChanges, toggleNote } from "../toggle-note";

const cwd = "/work";
const TOGGLE_NOTE_TYPE = "skills";

const REVERT_NOTE = [
  "This note supersedes earlier /skills notes.",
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

const options = {
  cwd,
  skills: [skill(skillA), skill(skillB)],
  contextFiles: [{ path: rules.path, content: rules.body }],
};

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
    skills: skills.length
      ? `<skills>\n${formatSkillsForPrompt(skills.map((resource) => skill(resource))).trim()}\n</skills>`
      : "",
  };

  if (withRules) {
    sections.project_context = `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="${rules.path}">\n${rules.body}\n</project_instructions>\n</project_context>`;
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

const view = (messages: ReadonlyArray<{ role: string }>) => [...snap(messages).view];

const frozen = (messages: ReadonlyArray<{ role: string }>, hidden?: ReadonlyArray<string>) =>
  planPrompt({
    ...snap(messages),
    resources,
    options,
    refreshSkills: false,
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
    expect(
      isInPrompt(
        { skills: "<location>&amp;&lt;&gt;&quot;&apos;</location>" },
        { kind: "skill", path: `&<>"'` },
      ),
    ).toBe(true);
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
        skills: [skill(skillA), { ...skill(skillA), description: "later" }, skill(skillB)],
        contextFiles: [{ path: rules.path, content: "c" }],
      },
      [
        { id: skillA.id, editability: "editable" },
        { id: skillB.id, editability: "manual-only" },
        { id: rules.id, editability: "editable" },
      ],
    );

    expect(listed.map(({ id }) => id)).toStrictEqual([rules.id, skillA.id]);
    expect(listed[1]?.body).toBe(skillA.body);
  });
});

describe("epoch and model view", () => {
  test("initial without a system message, frozen after, model-change after a switch", () => {
    expect(snap([]).epoch).toBe("initial");
    const user = { role: "user" };
    expect(snap([head([skillA]), assistant, switchTo("q", "m"), user]).epoch).toBe("model-change");
    expect(snap([head([skillA]), switchTo("p", "m"), user, switchTo("q", "m")]).epoch).toBe(
      "frozen",
    );
    expect(snap([head([skillA]), assistant]).epoch).toBe("frozen");
    expect(snap([head([skillA])]).epoch).toBe("frozen");
    expect(snap([head([skillA]), assistant, switchTo("p", "other")]).epoch).toBe("model-change");
    expect(
      snap([head([skillA]), assistant, switchTo("p", "other"), switchTo("p", "m")]).epoch,
    ).toBe("frozen");
  });

  test("resume restoring the same model stays frozen", () => {
    expect(
      snap([head([skillA]), switchTo("p", "other"), assistant, switchTo("p", "other")]).epoch,
    ).toBe("frozen");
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
  test("a model change applies the state and retires past overrides", () => {
    const plan = planPrompt({
      ...snap([head([skillA]), note([skillA.id]), assistant, switchTo("q", "m")]),
      resources,
      options,
      refreshSkills: false,
      desiredHidden: new Set([skillA.id]),
    });

    expect([...plan.hidden]).toStrictEqual([skillA.id]);
    expect(plan.note?.details.visible).toStrictEqual([skillB.id, rules.id].toSorted());
    expect(plan.note?.details).not.toHaveProperty("previewIds");
    expect(plan.note?.content).toBe(REVERT_NOTE);
  });

  test("a catalog update supersedes conflicting legacy notes before a switch to Claude", () => {
    const prior = [head([skillA, skillB]), legacyNote([skillB.id, rules.id]), assistant];
    const plan = planPrompt({
      ...snap(prior),
      resources,
      options,
      desiredHidden: new Set([skillB.id]),
      refreshSkills: true,
    });
    assert(plan.note);
    expect(plan.note.content).toBe(REVERT_NOTE);
    expect(plan.note.details.visible).toStrictEqual([skillA.id, rules.id].toSorted());
    const updated = [
      ...prior,
      head([skillA], false),
      { role: "custom", ...plan.note },
      assistant,
      switchTo("claude", "m"),
    ];
    expect(frozen(updated, [skillB.id]).note).toBeUndefined();
  });

  test("switching to OpenAI retires a matching override before the next catalog change", () => {
    const plan = planPrompt({
      ...snap([head([skillA]), note([skillB.id, rules.id]), assistant, switchTo("openai", "m")]),
      resources,
      options,
      desiredHidden: new Set([skillA.id]),
      refreshSkills: true,
    });
    expect(plan.note?.content).toBe(REVERT_NOTE);
  });

  test("renders enabled instructions with their content", () => {
    expect(frozen([head([skillA], false), assistant], [skillB.id]).note?.content).toContain(
      `<project_instructions path="${rules.path}">\nBe careful\n</project_instructions>`,
    );
  });
});

const ids = (paths: ReadonlyArray<string>) => new Set(paths.map((id) => resourcePathId(id, cwd)));

const planFor = (messages: ReadonlyArray<Item>, hidden: ReadonlyArray<string>) =>
  planPrompt({
    ...snap(messages),
    resources,
    options,
    refreshSkills: false,
    desiredHidden: ids(hidden),
  });

describe("standalone toggle notes", () => {
  test("reopening an unchanged legacy note does not repeat it", () => {
    const earlier = {
      ...legacyNote([skillB.id, rules.id]),
      content:
        "The user changed /skills. This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.\nDisabled skills (do not load unless the user invokes /skill:<name>): alpha",
    };
    const initial = head([skillA, skillB]);
    expect(planFor([initial, earlier, assistant], [skillA.id]).note).toBeUndefined();
  });

  test("a denial is reasserted when Pi re-renders the skills for another reader", () => {
    const denial = planFor([head([skillA, skillB]), assistant], [skillA.id]).note?.content;
    for (const reader of ["bash", "indirect"] as const) {
      const skills = `<skills>\n${formatSkillsForPrompt(options.skills, reader).trim()}\n</skills>`;
      const earlier = { ...head([skillA, skillB]), sections: { ...head([]).sections, skills } };
      const prior = { ...legacyNote([skillB.id, rules.id]), content: denial };
      expect(planFor([earlier, prior, assistant], [skillA.id]).note?.content).toBe(denial);
    }
  });

  test("a denial is reasserted when the tools change but the previewed reader does not", () => {
    const skills = `<skills>\n${formatSkillsForPrompt(options.skills, "indirect").trim()}\n</skills>`;
    const initial = { ...head([]), sections: { ...head([]).sections, skills } };
    const plan = (messages: ReadonlyArray<Item>, selectedTools: Array<string>) =>
      planPrompt({
        ...snap(messages),
        resources,
        options: { ...options, selectedTools },
        refreshSkills: false,
        desiredHidden: ids([skillA.id]),
      }).note;
    const denial = plan([initial, assistant], ["read", "orchestrator"]);
    assert(denial);
    const later = [initial, { role: "custom", ...denial }, assistant];
    expect(plan(later, ["read", "orchestrator"])).toBeUndefined();
    expect(plan(later, ["orchestrator", "read"])).toBeUndefined();
    expect(plan(later, ["read"])?.content).toBe(denial.content);
  });

  test("a model switch keeps the denial of an instruction another extension supplies", () => {
    const initial = head([skillA, skillB]);
    const { project_context = "" } = initial.sections;
    const supplied = { ...options, sections: { project_context } };
    const plan = (messages: ReadonlyArray<Item>) =>
      planPrompt({
        ...snap(messages),
        resources,
        options: supplied,
        refreshSkills: false,
        desiredHidden: ids([rules.id]),
      }).note;
    const denial = plan([initial, assistant]);
    assert(denial);
    const switched = [initial, { role: "custom", ...denial }, assistant, switchTo("openai", "m")];
    expect(plan(switched)).toBeUndefined();
    expect(denial.content).toContain(`Disabled instructions (disregard): ${rules.path}`);
  });

  test("a disabled instruction another extension supplies is denied at once and after each edit", () => {
    const plan = (messages: ReadonlyArray<Item>, body: string) =>
      planPrompt({
        ...snap(messages),
        resources,
        options: {
          ...options,
          sections: {
            project_context: `<project_instructions path="${rules.path}">\n${body}\n</project_instructions>`,
          },
        },
        refreshSkills: false,
        desiredHidden: ids([rules.id]),
      }).note;
    const denial = plan([], "First");
    assert(denial);
    expect(denial.content).toContain(`Disabled instructions (disregard): ${rules.path}`);
    const later = [head([skillA, skillB]), { role: "custom", ...denial }, assistant];
    expect(plan(later, "First")).toBeUndefined();
    expect(plan(later, "Second")?.content).toBe(denial.content);
  });

  test("an edited instruction the last note denied stays out when the settings can't be read", () => {
    const denied = [head([skillA, skillB]), note([skillA.id, skillB.id]), assistant];
    const hidden = (body: string) => [
      ...planPrompt({
        ...snap(denied),
        resources: [skillA, skillB, { ...rules, body }],
        options,
        refreshSkills: false,
        desiredHidden: undefined,
      }).hidden,
    ];
    expect(hidden(rules.body)).toStrictEqual([]);
    expect(hidden("Edited")).toStrictEqual([rules.id]);
  });

  test("a catalog edit refreshes a denial once even if a later hook restores it", () => {
    const initial = head([skillA, skillB]);
    const denial = planFor([initial, assistant], [skillA.id]).note;
    assert(denial);
    const edited = { ...options, skills: [skill({ ...skillA, body: "Updated" }), skill(skillB)] };
    const preview = (prior: typeof denial, current: typeof options = edited) =>
      planPrompt({
        ...snap([initial, { role: "custom", ...prior }, assistant]),
        resources,
        options: current,
        refreshSkills: false,
        desiredHidden: new Set([skillA.id]),
      });
    expect(preview(denial, options).note).toBeUndefined();
    const plan = preview(denial);
    assert(plan.note);
    expect(plan.note.content).toBe(denial.content);
    expect(preview(plan.note).note).toBeUndefined();
    const id = plan.note.details.previewIds?.skill;
    expect(id).toMatch(/^[0-9a-f]{64}$/u);
    expect(plan.note.details).toStrictEqual({
      version: 1,
      visible: [skillB.id, rules.id].toSorted(),
      previewIds: { skill: id },
    });
  });

  test("lists each denied skill and instruction separately in name order", () => {
    const path = "/work/sub/AGENTS.md";
    const nested = { ...rules, path, name: path, id: resourcePathId(path, cwd) };
    const catalog = [{ ...skillA, name: "zulu" }, skillB];
    const all = [nested, ...catalog, rules];
    const visible = new Set(all.map(({ id }) => id));
    const changes = toggleChanges(all, visible, new Set());
    const denial = toggleNote(changes, new Set(), "read");
    expect(denial.details.visible).toStrictEqual([]);
    expect(denial.content).toBe(
      [
        "This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.",
        "Disabled skills (do not load unless the user invokes /skill:<name>): beta, zulu",
        `Disabled instructions (disregard): ${rules.path}, ${path}`,
      ].join("\n"),
    );
  });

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
        "This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.",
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
});

function debugTargetOf(value: string | undefined): string | undefined {
  let target: string | undefined;
  const sink = cacheDebugSink(value, (path) => {
    target = path;
  });
  sink?.({ type: "discover", cwd: "/project", contributed: 0, durationMs: 0 });

  return target;
}

describe("cache debug", () => {
  test("resolves the target from the environment value", () => {
    vi.stubEnv("PI_CODING_AGENT_DIR", "/agent");
    vi.stubEnv("PI_SKILLS_CACHE_DEBUG", undefined);
    vi.stubEnv("PI_SKILL_TOGGLE_CACHE_DEBUG", undefined);

    try {
      expect(debugTargetOf(undefined)).toBeUndefined();
      expect(debugTargetOf("")).toBeUndefined();
      expect(debugTargetOf("0")).toBeUndefined();
      expect(debugTargetOf("1")).toBe("/agent/pi-skills-cache-debug.jsonl");
      expect(debugTargetOf("/tmp/x.jsonl")).toBe("/tmp/x.jsonl");
      expect(cacheDebugSink("0")).toBeUndefined();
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
    const plan = planPrompt({
      ...snapshot,
      resources,
      desiredHidden: undefined,
      options,
      refreshSkills: false,
    });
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
    const plan = planPrompt({
      ...snapshot,
      resources,
      desiredHidden,
      options,
      refreshSkills: false,
    });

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
    expect(record.skillsFingerprint).toMatch(/^[0-9a-f]{16}$/u);
    expect(record.skillsFingerprint).toBe(
      runRecord({
        sessionId: "s",
        model,
        snapshot,
        plan,
        resources,
        desiredHidden,
        options: { cwd, skills: [skill(skillA)], contextFiles: [] },
        durationMs: 1,
      }).skillsFingerprint,
    );
    expect(record.skillsFingerprint).not.toBe(
      runRecord({
        sessionId: "s",
        model,
        snapshot,
        plan,
        resources,
        desiredHidden,
        options: { cwd, skills: [skill(skillB)], contextFiles: [] },
        durationMs: 1,
      }).skillsFingerprint,
    );
    expect(usageRecord(usageOf(10, 90), "s")).toMatchObject({
      type: "usage",
      promptTokens: 100,
      cacheReadPercent: 90,
    });
    expect(usageRecord(usageOf(0, 0), "s")).toMatchObject({ cacheReadPercent: 0 });
    expect(usageRecord({ role: "user" }, "s")).toBeUndefined();
  });
});
