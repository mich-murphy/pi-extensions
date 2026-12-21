import assert from "node:assert/strict";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { planPrompt, promptSnapshot } from "../prompt-epoch";
import type { PromptPlan, PromptSnapshot, TranscriptMessage } from "../prompt-epoch";
import { RESOURCE_SECTIONS } from "../prompt-view";
import type { PromptResource, SkillReader } from "../prompt-view";
import { resourcePathId } from "../resource-path";
import type { ResourcePath } from "../resource-path";
import { noteView } from "../toggle-note";
import type { ToggleNote } from "../toggle-note";
import { assertProperty } from "./hegel-property";
import { timeoutOverTenfold } from "./test-timeouts";

const cwd = "/work";
const revertBody = "The system prompt's skills and project instructions apply as listed.";

function adviceBody(content: string): string {
  return content.split("\n").slice(1).join("\n");
}

const MODELS = [
  { provider: "p", id: "m" },
  { provider: "p", id: "n" },
  { provider: "q", id: "m" },
] as const;

type Item =
  | {
      readonly role: "system";
      readonly content: string;
      readonly sections: Readonly<Record<string, string | null>>;
      readonly timestamp: number;
    }
  | { readonly role: "assistant"; readonly provider: string; readonly model: string }
  | { readonly role: "model_change"; readonly provider: string; readonly modelId: string }
  | ({ readonly role: "custom" } & ToggleNote);

type World = {
  readonly resources: ReadonlyArray<PromptResource>;
  readonly hidden: Set<ResourcePath>;
  readonly items: Array<Item>;
  selected: number;
  listed: ReadonlySet<ResourcePath>;
  visible: ReadonlySet<ResourcePath>;
};

function resourceAt(index: number, isSkill: boolean): PromptResource {
  const path = isSkill ? `/s/${index} & <b>/SKILL.md` : `/work/${index}/AGENTS.md`;

  return {
    id: resourcePathId(path, cwd),
    kind: isSkill ? "skill" : "instruction",
    path,
    name: isSkill ? `skill${index}` : path,
    body: `body ${index} <x>`,
  };
}

function skillOf(resource: PromptResource): Skill {
  return {
    name: resource.name,
    description: resource.body,
    filePath: resource.path,
    baseDir: "/s",
    sourceInfo: { path: resource.path, source: "local", scope: "user", origin: "top-level" },
    disableModelInvocation: false,
  };
}

function renderSection(
  kind: PromptResource["kind"],
  resources: ReadonlyArray<PromptResource>,
  visible: ReadonlySet<string>,
): string {
  const shown = resources.filter((resource) => resource.kind === kind && visible.has(resource.id));

  if (shown.length === 0) {
    return "";
  }
  if (kind === "skill") {
    return `<skills>\n${formatSkillsForPrompt(shown.map((resource) => skillOf(resource))).trim()}\n</skills>`;
  }
  const blocks = shown.map(
    ({ path, body }) => `<project_instructions path="${path}">\n${body}\n</project_instructions>`,
  );
  return `<project_context>\nProject-specific instructions and guidelines:\n\n${blocks.join("\n\n")}\n</project_context>`;
}

function systemMessage(
  resources: ReadonlyArray<PromptResource>,
  visible: ReadonlySet<string>,
  kinds: ReadonlySet<string>,
): Item {
  const sections: Record<string, string | null> = {};

  for (const kind of ["skill", "instruction"] as const) {
    if (kinds.has(kind)) {
      sections[RESOURCE_SECTIONS[kind]] = renderSection(kind, resources, visible) || null;
    }
  }

  return { role: "system", content: "", sections, timestamp: 1 };
}

function promptOptions(resources: ReadonlyArray<PromptResource>) {
  return {
    cwd,
    skills: resources.flatMap((resource) => (resource.kind === "skill" ? [skillOf(resource)] : [])),
    contextFiles: resources.flatMap(({ kind, path, body }) =>
      kind === "instruction" ? [{ path, content: body }] : [],
    ),
  };
}

function snapshotOf(world: World): PromptSnapshot {
  return promptSnapshot(
    {
      messages: world.items.filter(({ role }) => role !== "model_change"),
      entries: world.items.map((item) => ({
        sourceEntry:
          item.role === "model_change"
            ? { ...item, type: "model_change" }
            : { type: "message", message: item },
      })),
    },
    world.resources,
  );
}

function planOf(world: World, snapshot: PromptSnapshot): PromptPlan {
  return planPrompt({
    ...snapshot,
    resources: world.resources,
    options: promptOptions(world.resources),
    refreshSkills: false,
    desiredHidden: new Set(world.hidden),
  });
}

function ids(resources: ReadonlyArray<{ readonly id: string }>): Array<string> {
  return resources.map(({ id }) => id).toSorted();
}

function assertPlan(
  world: World,
  snapshot: PromptSnapshot,
  plan: PromptPlan,
  desired: ReadonlySet<ResourcePath>,
): void {
  const { resources } = world;
  const listed = snapshot.epoch === "frozen" ? world.listed : desired;
  assert.deepEqual(plan.hidden, complement(resources, listed));
  assert.deepEqual(
    ids(plan.changes.enabled),
    ids(resources.filter(({ id }) => desired.has(id) && !listed.has(id))),
  );
  assert.deepEqual(
    ids(plan.changes.disabled),
    ids(resources.filter(({ id }) => !desired.has(id) && listed.has(id))),
  );

  if (plan.note !== undefined) {
    const recorded = noteView({ role: "custom", ...plan.note });
    assert.deepEqual([...(recorded ?? [])].toSorted(), [...plan.note.details.visible]);
    assert.deepEqual([...plan.note.details.visible], [...desired].toSorted());
  }

  if (snapshot.epoch === "initial") {
    assert.equal(plan.note, undefined);
  }

  if (snapshot.epoch === "frozen") {
    const converged = resources.every(({ id }) => world.visible.has(id) === desired.has(id));
    assert.equal(
      plan.note === undefined,
      converged,
      "unchanged bodies need a note iff the view differs",
    );
  }

  if (snapshot.epoch === "model-change") {
    const retires = world.resources.some(
      ({ id }) => world.listed.has(id) !== world.visible.has(id),
    );
    assert.equal(plan.note !== undefined, retires, "a model switch retires prior advice once");
    if (plan.note !== undefined) {
      assert.equal(adviceBody(plan.note.content), revertBody);
    }
  }
}

function respond(world: World): void {
  const snapshot = snapshotOf(world);
  assert.deepEqual(
    [...snapshot.view].toSorted(),
    [...world.visible].toSorted(),
    "prior visibility",
  );
  const plan = planOf(world, snapshot);
  const desired = complement(world.resources, world.hidden);
  assertPlan(world, snapshot, plan, desired);

  if (snapshot.epoch === "initial") {
    world.items.push(systemMessage(world.resources, desired, new Set(["skill", "instruction"])));
    world.listed = desired;
  } else if (snapshot.epoch === "model-change") {
    const patched = world.resources
      .filter(({ id }) => world.listed.has(id) !== desired.has(id))
      .map(({ kind }) => kind);
    world.items.push(systemMessage(world.resources, desired, new Set(patched)));
    world.listed = desired;
  }
  world.visible = desired;

  if (plan.note !== undefined) {
    world.items.push({ role: "custom", ...plan.note });
  }

  const model = MODELS[world.selected] ?? MODELS[0];
  world.items.push({ role: "assistant", provider: model.provider, model: model.id });

  const after = snapshotOf(world);
  assert.deepEqual([...after.view].toSorted(), [...desired].toSorted(), "the view converges");
  assert.equal(after.epoch, "frozen");
  assert.equal(planOf(world, after).note, undefined, "replanning needs no note");
}

const machine: stateful.StateMachine<World> = {
  rules: {
    toggle: (tc, world) => {
      tc.assume(world.resources.length > 0);
      const id = tc.draw(sampledFrom(world.resources.map((resource) => resource.id)));

      if (!world.hidden.delete(id)) {
        world.hidden.add(id);
      }
    },
    respond: {
      weight: 3,
      apply: (_tc: TestCase, world: World) => {
        respond(world);
      },
    },
    selectModel: (tc, world) => {
      const index = tc.draw(integers({ minValue: 0, maxValue: MODELS.length - 1 }));
      const model = MODELS[index] ?? MODELS[0];
      world.items.push({
        role: "model_change",
        provider: model.provider,
        modelId: model.id,
      });
      world.selected = index;
    },
    dropResponses: (_tc, world) => {
      const kept = world.items.filter(({ role }) => role === "system" || role === "custom");
      world.items.splice(0, world.items.length, ...kept);
    },
  },
};

function newWorld(tc: TestCase): World {
  const count = tc.draw(integers({ minValue: 0, maxValue: 6 }));
  const kinds = Array.from({ length: count }, () => tc.draw(booleans()));

  return {
    resources: kinds.map((isSkill, index) => resourceAt(index, isSkill)),
    hidden: new Set(),
    items: [],
    selected: 0,
    listed: new Set(),
    visible: new Set(),
  };
}

describe("prompt-epoch properties", () => {
  test(
    "prompt plans converge across toggles, model switches, and dropped responses",
    { timeout: propertyTimeout(timeoutOverTenfold(30_000, 520)) },
    () => {
      assertProperty(
        "prompt-epoch",
        "prompt plans converge across toggles, model switches, and dropped responses",
        (tc) => {
          stateful.run(tc, machine, newWorld(tc));
        },
      );
    },
  );
});

type Branch = {
  items: Array<TranscriptMessage>;
  listed: Set<ResourcePath>;
  visible: Set<ResourcePath>;
  advice: ReadonlyMap<ResourcePath, boolean>;
};

type ReplayWorld = {
  resources: ReadonlyArray<PromptResource>;
  current: Branch;
  other: Branch;
};

function select(set: Set<ResourcePath>, id: ResourcePath, show: boolean) {
  if (show) {
    set.add(id);
  } else {
    set.delete(id);
  }
}

function patchSkill(
  resources: ReadonlyArray<PromptResource>,
  branch: Branch,
  wanted: ReadonlySet<ResourcePath>,
) {
  const skill = resources.find(({ kind }) => kind === "skill");
  assert.ok(skill);
  const show = wanted.has(skill.id);
  if (branch.listed.has(skill.id) !== show) {
    select(branch.listed, skill.id, show);
    select(branch.visible, skill.id, show);
    branch.items.push(systemMessage(resources, branch.listed, new Set(["skill"])));
  }
}

function complement(resources: ReadonlyArray<PromptResource>, visible: ReadonlySet<ResourcePath>) {
  return new Set(resources.flatMap(({ id }) => (visible.has(id) ? [] : [id])));
}

function checkBranch(
  resources: ReadonlyArray<PromptResource>,
  branch: Branch,
  hidden: ReadonlySet<ResourcePath>,
  refreshSkills = false,
) {
  const snapshot = () => promptSnapshot({ entries: [], messages: branch.items }, resources);
  const plan = (prior: PromptSnapshot) =>
    planPrompt({
      ...prior,
      resources,
      desiredHidden: hidden,
      options: promptOptions(resources),
      refreshSkills,
    });
  const before = snapshot();
  assert.equal(before.epoch, "frozen");
  assert.deepEqual(before.view, branch.visible, "current branch visibility");
  const next = plan(before);
  const wanted = complement(resources, hidden);
  if (refreshSkills) {
    patchSkill(resources, branch, wanted);
  }
  assert.deepEqual(next.hidden, complement(resources, branch.listed));
  const advice = new Map(
    resources.flatMap(({ id }) => {
      const show = wanted.has(id);
      return branch.listed.has(id) === show ? [] : [[id, show] as const];
    }),
  );
  const needsNote = resources.some(
    ({ id }) =>
      branch.advice.get(id) !== advice.get(id) || branch.visible.has(id) !== wanted.has(id),
  );
  assert.equal(next.note !== undefined, needsNote, "changed, invalidated, or retired advice only");
  if (next.note !== undefined) {
    if (advice.size === 0) {
      assert.equal(
        adviceBody(next.note.content),
        revertBody,
        "retirement withdraws the old advice",
      );
    }
    assert.deepEqual(
      next.note.details.visible,
      [...wanted].toSorted(),
      "standalone note contains full desired visibility",
    );
    branch.items.push(noteMessage(next.note));
    branch.visible = wanted;
  }
  branch.advice = advice;
  assert.deepEqual(branch.visible, wanted, "current branch converges");
  const replayed = snapshot();
  assert.deepEqual(replayed.view, wanted, "replayed transcript converges");
  assert.equal(plan(replayed).note, undefined, "stable branch cannot accumulate notes");
}

function dropOlderNotes(branch: Branch) {
  const lastCustom = branch.items.findLastIndex(({ role }) => role === "custom");
  branch.items = branch.items.filter(({ role }, i) => role !== "custom" || i === lastCustom);
}

const replayMachine: stateful.StateMachine<ReplayWorld> = {
  rules: {
    checkout: (_tc, world) => {
      const previous = world.current;
      world.current = world.other;
      world.other = previous;
      checkBranch(
        world.resources,
        world.current,
        complement(world.resources, world.current.visible),
      );
    },
    dropOlderNotes: (_tc, world) => {
      dropOlderNotes(world.current);
    },
    plan: (tc, world) => {
      const hidden = new Set(
        world.resources.flatMap(({ id }) => (tc.draw(booleans()) ? [id] : [])),
      );
      checkBranch(
        world.resources,
        world.current,
        hidden,
        tc.draw(booleans(), "refresh skill catalog"),
      );
    },
  },
};

const replayLabels = [
  "native-refresh-without-advice",
  "native-refresh-retires-advice",
  "latest-legacy-note",
  "patch-overrides-one-kind",
  "latest-alone",
  "branch-diverged",
  "retire-and-reapply",
] as const;

function replayHistory(tc: TestCase, hit: (label: (typeof replayLabels)[number]) => void) {
  const index = tc.draw(integers({ minValue: 0, maxValue: 64 }));
  const skill = resourceAt(index, true);
  const instruction = resourceAt(index, false);
  const resources = [skill, instruction];
  const baseline = new Set([instruction.id]);
  const left: Branch = {
    items: [systemMessage(resources, baseline, new Set(["skill", "instruction"]))],
    listed: baseline,
    visible: new Set(baseline),
    advice: new Map(),
  };
  const step = (branch: Branch, hidden: ReadonlyArray<ResourcePath>, refresh = false) => {
    checkBranch(resources, branch, new Set(hidden), refresh);
  };
  step(left, [], true);
  step(left, [skill.id], true);
  hit("native-refresh-without-advice");
  step(left, []);
  const right: Branch = {
    items: [...left.items, legacyAdvice(instruction, true)],
    listed: new Set(left.listed),
    visible: new Set(),
    advice: new Map([[instruction.id, false]]),
  };
  step(right, [skill.id, instruction.id]);
  hit("latest-legacy-note");
  patchSkill(resources, right, new Set([skill.id]));
  step(right, [instruction.id]);
  hit("patch-overrides-one-kind");
  dropOlderNotes(right);
  step(right, [instruction.id]);
  hit("latest-alone");
  step(left, []);
  hit("branch-diverged");
  const before = left.items.length;
  step(left, [skill.id]);
  step(left, []);
  assert.equal(left.items.length, before + 2, "retire and reapply the same override");
  hit("retire-and-reapply");
  step(left, [], true);
  hit("native-refresh-retires-advice");
  stateful.run(tc, replayMachine, { resources, current: left, other: right }, { stepCount: 5 });
}

const noteLabels = [
  "read",
  "bash",
  "indirect",
  "restates-earlier-enabled-skill",
  "instruction-body-only-if-enabled",
  "revert",
] as const;
const toolOptions = {
  read: { selectedTools: ["bash", "read"] },
  bash: { selectedTools: ["read", "bash", "edit"], hiddenTools: ["read"] },
  indirect: { selectedTools: ["read", "bash", "edit"], hiddenTools: ["read", "bash"] },
};

function drawNote(tc: TestCase) {
  const reader = tc.draw(sampledFrom<SkillReader>(["read", "bash", "indirect"]));
  const offset = tc.draw(integers({ minValue: 0, maxValue: 40 })) * 10;
  const marker = tc.draw(
    sampledFrom(['sample <tag> & quote "', "multi-line\nexcerpt", "quote ' & >"]),
  );
  const prior = resourceAt(offset, true);
  const added = { ...resourceAt(offset + 1, true), body: `new skill body ${marker}` };
  const removed = resourceAt(offset + 2, true);
  const dropped = { ...resourceAt(offset + 3, false), body: `removed instruction ${marker}` };
  const restored = { ...resourceAt(offset + 4, false), body: `restored instruction ${marker}` };
  return { reader, prior, added, removed, dropped, restored };
}

function renderedNote(draw: ReturnType<typeof drawNote>) {
  const { reader, prior, added, removed, dropped, restored } = draw;
  const resources = [restored, removed, added, dropped, prior];
  const baseline = new Set([removed.id, dropped.id]);
  const head = systemMessage(resources, baseline, new Set(["skill", "instruction"]));
  const priorNote = {
    role: "custom",
    customType: "skills",
    details: { visible: [...baseline, prior.id] },
  };
  const snapshot = promptSnapshot({ entries: [], messages: [head, priorNote] }, resources);
  const options = { ...promptOptions(resources), ...toolOptions[reader] };
  const plan = (desiredHidden: Set<ResourcePath>) =>
    planPrompt({ ...snapshot, options, resources, refreshSkills: false, desiredHidden });
  const changed = plan(new Set([removed.id, dropped.id])).note;
  assert.ok(changed);
  assert.deepEqual(changed.details.visible, ids([prior, added, restored]));
  assert.equal(changed.display, false);
  const revert = plan(new Set([prior.id, added.id, restored.id])).note;
  assert.match(
    revert?.content ?? "",
    /\nThe system prompt's skills and project instructions apply as listed\.$/u,
  );
  assert.doesNotMatch(revert?.content ?? "", /(?:Enabled|Disabled) (?:skills|instructions)/u);
  return changed.content;
}

function assertRenderedNote(draw: ReturnType<typeof drawNote>) {
  const { reader, prior, added, removed, dropped, restored } = draw;
  const content = renderedNote(draw);
  const skillBlock = /\nEnabled skills:\n(?<skills>[\s\S]+?)\nEnabled instructions:/u.exec(content)
    ?.groups?.skills;
  assert.equal(
    skillBlock,
    formatSkillsForPrompt([skillOf(prior), skillOf(added)], reader).trim(),
    "Pi reader-specific enabled skill block",
  );
  assert.ok(
    content.includes(
      `Disabled skills (do not load unless the user invokes /skill:<name>): ${removed.name}\n`,
    ),
  );
  assert.ok(content.includes(`Disabled instructions (disregard): ${dropped.path}\n`));
  assert.ok(
    content.includes(
      `<project_instructions path="${restored.path}">\n${restored.body}\n</project_instructions>`,
    ),
  );
  assert.ok(!content.includes(dropped.body));
}

const replayCases = 80;

describe("prompt branch replay and note text properties", () => {
  test(
    "replays the checked-out branch after dropping older notes",
    async () => {
      const hits = await reachRun(propertySettings(replayCases), replayLabels, (tc, hit) => {
        replayHistory(tc, hit);
      });
      expect(hits.size).toBe(replayLabels.length);
    },
    propertyTimeout(5000, replayCases),
  );

  test(
    "standalone notes render Pi reader-specific skills and only enabled instruction bodies",
    async () => {
      const hits = await reachRun(propertySettings(replayCases), noteLabels, (tc, hit) => {
        const draw = drawNote(tc);
        assertRenderedNote(draw);
        hit(draw.reader);
        hit("restates-earlier-enabled-skill");
        hit("instruction-body-only-if-enabled");
        hit("revert");
      });
      expect(hits.size).toBe(noteLabels.length);
    },
    propertyTimeout(5000, replayCases),
  );
});

function planOptions(
  resources: ReadonlyArray<PromptResource>,
  messages: ReadonlyArray<TranscriptMessage>,
  desiredHidden: ReadonlySet<ResourcePath>,
) {
  return planPrompt({
    ...promptSnapshot({ entries: [], messages }, resources),
    resources,
    desiredHidden,
    options: promptOptions(resources),
    refreshSkills: false,
  });
}

function drawEditedResource(tc: TestCase, skill = tc.draw(booleans())) {
  const original = resourceAt(tc.draw(integers({ minValue: 0, maxValue: 999 })), skill);
  const old = { ...original, body: tc.draw(text()) };
  const body = `Example: The user changed /skills. This note supersedes earlier /skills notes. ${old.body}`;
  return { old, edited: { ...old, body } };
}

function catalog(resource: PromptResource, visible: boolean) {
  return systemMessage([resource], new Set(visible ? [resource.id] : []), new Set([resource.kind]));
}

function noteMessage(note: ToggleNote) {
  return { ...note, role: "custom" } as const;
}

function expectedEnabled(edited: PromptResource): string {
  return edited.kind === "instruction"
    ? `Enabled instructions:\n<project_instructions path="${edited.path}">\n${edited.body}\n</project_instructions>`
    : `Enabled skills:\n${formatSkillsForPrompt([skillOf(edited)]).trim()}`;
}

function expectedDisabled(resource: PromptResource): string {
  return resource.kind === "instruction"
    ? `Disabled instructions (disregard): ${resource.path}`
    : `Disabled skills (do not load unless the user invokes /skill:<name>): ${resource.name}`;
}

function legacyAdvice(
  resource: PromptResource,
  listed: boolean,
  visible: ReadonlyArray<ResourcePath> = listed ? [] : [resource.id],
) {
  const body = listed ? expectedDisabled(resource) : expectedEnabled(resource);
  return {
    role: "custom",
    customType: "pi-skill-toggle",
    content: `The user changed /skill-toggle. This note supersedes earlier /skill-toggle notes and overrides the skills and project instructions listed in the system prompt.\n${body}`,
    details: { version: 1, visible },
  } as const;
}

describe("prompt override continuity", () => {
  test("a disabled instruction is withheld once its file changes", () => {
    assertProperty("prompt-epoch", "never sends the new body of a disabled instruction", (tc) => {
      const { old, edited } = drawEditedResource(tc, false);
      const hidden = new Set([old.id]);
      const head = catalog(old, true);
      const denied = planOptions([old], [head], hidden);
      assert.ok(denied.note);
      assert.deepEqual(denied.hidden, new Set(), "unchanged text stays in the cached prompt");
      assert.equal(adviceBody(denied.note.content), expectedDisabled(old));
      const changed = planOptions([edited], [head, noteMessage(denied.note)], hidden);
      assert.ok(changed.note);
      assert.deepEqual(changed.hidden, hidden);
      assert.equal(adviceBody(changed.note.content), revertBody);
      const replay = [
        head,
        noteMessage(denied.note),
        catalog(edited, false),
        noteMessage(changed.note),
      ];
      const next = planOptions([edited], replay, hidden);
      assert.deepEqual(next.hidden, hidden);
      assert.equal(next.note, undefined);
    });
  });

  test("editing a natively listed but disabled skill reasserts its note exactly once", () => {
    assertProperty("prompt-epoch", "retains an ordered denial after a same-path edit", (tc) => {
      const { old, edited } = drawEditedResource(tc, true);
      const head = catalog(old, true);
      const hidden = new Set([old.id]);
      const prior = legacyAdvice(old, true);
      const foreign = {
        role: "system",
        timestamp: 2,
        content: "",
        sections: { fixture: renderSection(edited.kind, [edited], new Set([edited.id])) },
      };
      assert.equal(planOptions([old], [head, prior, foreign], hidden).note, undefined);
      const pending = [head, prior, foreign];
      const persisted = [...pending, catalog(edited, true)];
      const beforePatch = planOptions([edited], pending, hidden).note;
      assert.ok(beforePatch, "reasserts the denial after a pending same-section patch");
      const afterPatch = planOptions([edited], persisted, hidden).note;
      assert.ok(afterPatch, "reasserts the denial invalidated by a persisted patch");
      const late = planOptions([old], persisted, hidden).note;
      assert.ok(late, "recover after a later handler edited the section");
      for (const [preview, correction] of [
        [edited, beforePatch],
        [edited, afterPatch],
        [old, late],
      ] as const) {
        assert.equal(adviceBody(correction.content), adviceBody(prior.content));
        assert.deepEqual(correction.details.visible, []);
        const replay = [...persisted, noteMessage(correction)];
        assert.equal(planOptions([preview], replay, hidden).note, undefined, "stable preview");
      }
      const revised = [...persisted, noteMessage(beforePatch)];
      assert.ok(planOptions([old], revised, hidden).note, "reassert after a visible reversal");
    });
  });

  test("a note-only enabled resource uses the current body and is stable on the next request", () => {
    assertProperty("prompt-epoch", "updates an enabled override at the same path", (tc) => {
      const { old, edited } = drawEditedResource(tc);
      const head = catalog(old, false);
      const desired = new Set<ResourcePath>();
      const prior = legacyAdvice(old, false);
      assert.equal(planOptions([old], [head, prior], desired).note, undefined);
      const current = planOptions([edited], [head, prior], desired).note;
      assert.ok(current, "updates stale enabled advice without a section patch");
      assert.equal(adviceBody(current.content), expectedEnabled(edited));
      assert.deepEqual(current.details.visible, [edited.id]);
      assert.equal(
        planOptions([edited], [head, prior, noteMessage(current)], desired).note,
        undefined,
      );
    });
  });

  test("withdrawing the last note-only override retires it in either direction", () => {
    assertProperty("prompt-epoch", "retires a disappeared grant or denial exactly once", (tc) => {
      const { old } = drawEditedResource(tc);
      const listed = tc.draw(booleans());
      const head = catalog(old, listed);
      const prior = legacyAdvice(old, listed);
      const retirement = planOptions([], [head, prior], new Set()).note;
      assert.ok(retirement, "retiring the last resource supersedes old advice");
      assert.equal(adviceBody(retirement.content), revertBody);
      assert.deepEqual(retirement.details.visible, []);
      assert.equal(
        planOptions([], [head, prior, catalog(old, false), noteMessage(retirement)], new Set())
          .note,
        undefined,
      );
    });
  });

  test("editing the other native section never refreshes a still-current note", () => {
    assertProperty("prompt-epoch", "scopes reassertion to the section with an override", (tc) => {
      const { old, edited } = drawEditedResource(tc);
      const other = resourceAt(1000, old.kind === "instruction");
      const messages = [catalog(old, true), catalog(other, true)];
      const resources = [old, other];
      const hidden = new Set([old.id]);
      const prior = legacyAdvice(old, true, [other.id]);
      const revised = { ...other, body: edited.body };
      assert.equal(planOptions(resources, [...messages, prior], hidden).note, undefined);
      assert.equal(planOptions([old, revised], [...messages, prior], hidden).note, undefined);
    });
  });

  test("a late skill edit leaves the denials of both sections stable", () => {
    assertProperty("prompt-epoch", "keeps both denials after a later handler's edit", (tc) => {
      const { old: skill, edited } = drawEditedResource(tc, true);
      const instruction = resourceAt(1000, false);
      const resources = [skill, instruction];
      const messages = [catalog(skill, true), catalog(instruction, true)];
      const both = new Set([skill.id, instruction.id]);
      const denial = planOptions(resources, messages, both).note;
      assert.ok(denial);
      const patched = [...messages, catalog(edited, true), noteMessage(denial)];
      assert.equal(planOptions(resources, patched, both).note, undefined, "stable late edit");
      assert.equal(
        planOptions([edited, instruction], patched, both).note,
        undefined,
        "the preview caught up without changing either final section",
      );
    });
  });
});
