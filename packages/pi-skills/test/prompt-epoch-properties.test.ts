import assert from "node:assert/strict";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { planPrompt, promptSnapshot } from "../prompt-epoch";
import type { PromptPlan, PromptSnapshot, TranscriptMessage } from "../prompt-epoch";
import { isInPrompt, RESOURCE_SECTIONS, skillReader } from "../prompt-view";
import type { PromptResource, SkillReader } from "../prompt-view";
import { resourcePathId } from "../resource-path";
import type { ResourcePath } from "../resource-path";
import { noteView } from "../toggle-note";
import type { ToggleNote } from "../toggle-note";
import { assertProperty } from "./hegel-property";
import { timeoutOverTenfold } from "./test-timeouts";

const cwd = "/work";

const MODELS = [
  { provider: "p", id: "m" },
  { provider: "p", id: "n" },
  { provider: "q", id: "m" },
] as const;

type Item =
  | {
      readonly role: "system";
      readonly content: string;
      readonly sections: Readonly<Record<string, string>>;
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

  return kind === "skill"
    ? formatSkillsForPrompt(shown.map((resource) => skillOf(resource))).trim()
    : shown
        .map(({ path }) => `<project_instructions path="${path}">\nx\n</project_instructions>`)
        .join("\n");
}

function systemMessage(
  resources: ReadonlyArray<PromptResource>,
  visible: ReadonlySet<string>,
  kinds: ReadonlySet<string>,
): Item {
  const sections: Record<string, string> = {};

  for (const kind of ["skill", "instruction"] as const) {
    if (kinds.has(kind)) {
      sections[RESOURCE_SECTIONS[kind]] = renderSection(kind, resources, visible);
    }
  }

  return { role: "system", content: "", sections, timestamp: 1 };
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
    reader: "read",
    desiredHidden: new Set(world.hidden),
  });
}

function desiredVisible(world: World): Set<string> {
  return new Set(world.resources.filter(({ id }) => !world.hidden.has(id)).map(({ id }) => id));
}

function ids(resources: ReadonlyArray<{ readonly id: string }>): Array<string> {
  return resources.map(({ id }) => id).toSorted();
}

function assertPlan(world: World, snapshot: PromptSnapshot, plan: PromptPlan): void {
  const desired = desiredVisible(world);
  const { enabled, disabled } = plan.changes;
  const overlap = ids(enabled).filter((id) => ids(disabled).includes(id));
  assert.deepEqual(overlap, [], "enabled and disabled changes are disjoint");
  assert.ok(enabled.every(({ id }) => desired.has(id)));
  assert.ok(disabled.every(({ id }) => !desired.has(id)));

  if (plan.note !== undefined) {
    const recorded = noteView({ role: "custom", ...plan.note });
    assert.deepEqual([...(recorded ?? [])].toSorted(), [...plan.note.details.visible]);
    assert.deepEqual([...plan.note.details.visible], [...desired].toSorted());
  }

  if (snapshot.epoch === "initial") {
    assert.equal(plan.note, undefined);
  }

  if (snapshot.epoch === "frozen") {
    assertFrozen(world, snapshot, plan, desired);
  }

  if (snapshot.epoch === "model-change") {
    const patched = patchedKinds(world, snapshot);

    const converged = world.resources.every(
      (resource) =>
        (patched.has(resource.kind) ? true : snapshot.view.has(resource.id)) ===
          desired.has(resource.id) || patched.has(resource.kind),
    );

    assert.equal(plan.note === undefined, converged, "model-change note only for unpatched kinds");
  }
}

function assertFrozen(
  world: World,
  snapshot: PromptSnapshot,
  plan: PromptPlan,
  desired: ReadonlySet<string>,
): void {
  const { resources } = world;

  for (const resource of resources) {
    const listed = isInPrompt(snapshot.sections, resource);
    assert.equal(plan.hidden.has(resource.id), !listed, "a frozen prompt keeps its sections");
  }

  const listedNow = (resource: PromptResource): boolean => isInPrompt(snapshot.sections, resource);
  assert.deepEqual(
    ids(plan.changes.enabled),
    ids(resources.filter((resource) => desired.has(resource.id) && !listedNow(resource))),
  );
  assert.deepEqual(
    ids(plan.changes.disabled),
    ids(resources.filter((resource) => !desired.has(resource.id) && listedNow(resource))),
  );
  const converged = resources.every(({ id }) => snapshot.view.has(id) === desired.has(id));
  assert.equal(plan.note === undefined, converged, "a note exists iff the view differs");
}

function patchedKinds(world: World, snapshot: PromptSnapshot): Set<string> {
  const desired = desiredVisible(world);

  return new Set(
    world.resources
      .filter((resource) => isInPrompt(snapshot.sections, resource) !== desired.has(resource.id))
      .map(({ kind }) => kind),
  );
}

function respond(world: World): void {
  const snapshot = snapshotOf(world);
  const plan = planOf(world, snapshot);
  assertPlan(world, snapshot, plan);
  const desired = desiredVisible(world);

  if (snapshot.epoch === "initial") {
    world.items.push(systemMessage(world.resources, desired, new Set(["skill", "instruction"])));
  } else if (snapshot.epoch === "model-change") {
    world.items.push(systemMessage(world.resources, desired, patchedKinds(world, snapshot)));
  }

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
    compact: (_tc, world) => {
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
  };
}

describe("prompt-epoch properties", () => {
  test(
    "prompt plans converge under toggles, responses, model switches, and compaction",
    { timeout: propertyTimeout(timeoutOverTenfold(30_000, 520)) },
    () => {
      assertProperty(
        "prompt-epoch",
        "prompt plans converge under toggles, responses, model switches, and compaction",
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
  view: Set<ResourcePath>;
};

type ReplayWorld = {
  resources: ReadonlyArray<PromptResource>;
  left: Branch;
  right: Branch;
  branch: "left" | "right";
};

function applySelection(set: Set<ResourcePath>, id: ResourcePath, show: boolean) {
  if (show) {
    set.add(id);
  } else {
    set.delete(id);
  }
}

function checkBranch(world: ReplayWorld, hidden: ReadonlySet<ResourcePath>, refreshSkills = false) {
  const branch = world[world.branch];
  const snapshot = promptSnapshot({ entries: [], messages: branch.items }, world.resources);
  assert.equal(snapshot.epoch, "frozen");
  assert.deepEqual(
    [...snapshot.view].toSorted(),
    [...branch.view].toSorted(),
    "current branch visibility",
  );
  const plan = planPrompt({
    ...snapshot,
    resources: world.resources,
    desiredHidden: hidden,
    reader: "read",
    refreshSkills,
  });
  const reset = refreshSkills && refreshBranchCatalog(world.resources, branch, hidden);
  const desired = world.resources.filter(({ id }) => !hidden.has(id));
  const changed = world.resources.some(({ id }) => branch.view.has(id) === hidden.has(id));
  assert.deepEqual(
    [...plan.hidden].toSorted(),
    ids(world.resources.filter(({ id }) => !branch.listed.has(id))),
  );
  assert.equal(plan.note !== undefined, changed || reset, "changed view or retired override");
  if (plan.note !== undefined) {
    assert.deepEqual(
      plan.note.details.visible,
      ids(desired),
      "standalone note contains full desired visibility",
    );
    branch.items.push({ ...plan.note, role: "custom" } satisfies Extract<Item, { role: "custom" }>);
    branch.view = new Set(desired.map(({ id }) => id));
  }
}

function refreshBranchCatalog(
  resources: ReadonlyArray<PromptResource>,
  branch: Branch,
  hidden: ReadonlySet<ResourcePath>,
): boolean {
  const skill = resources.find(({ kind }) => kind === "skill");
  assert.ok(skill);
  const visible = !hidden.has(skill.id);
  if (branch.listed.has(skill.id) === visible) {
    return false;
  }
  const hadOverride = branch.view.has(skill.id) === visible;
  applySelection(branch.listed, skill.id, visible);
  applySelection(branch.view, skill.id, visible);
  branch.items.push(systemMessage(resources, branch.listed, new Set(["skill"])));
  return hadOverride;
}

function compactBranch(branch: Branch) {
  const lastCustom = branch.items.findLastIndex(({ role }) => role === "custom");
  branch.items = branch.items.filter(
    ({ role }, index) => role !== "custom" || index === lastCustom,
  );
}

const replayMachine: stateful.StateMachine<ReplayWorld> = {
  rules: {
    checkout: (_tc, world) => {
      world.branch = world.branch === "left" ? "right" : "left";
      const on = world[world.branch].view;
      checkBranch(world, new Set(world.resources.flatMap(({ id }) => (on.has(id) ? [] : [id]))));
    },
    compact: (_tc, world) => {
      compactBranch(world[world.branch]);
    },
    plan: (tc, world) => {
      const hidden = new Set(
        world.resources.flatMap(({ id }) => (tc.draw(booleans()) ? [id] : [])),
      );
      checkBranch(world, hidden, tc.draw(booleans(), "refresh skill catalog"));
    },
  },
};

const replayLabels = [
  "latest-legacy-note",
  "patch-overrides-one-kind",
  "latest-alone",
  "branch-diverged",
  "toggle-back-without-send",
] as const;

function branchPrefix(tc: TestCase) {
  const index = tc.draw(integers({ minValue: 0, maxValue: 64 }));
  const skill = resourceAt(index, true);
  const instruction = resourceAt(index, false);
  const resources = [skill, instruction];
  const baseline = new Set([instruction.id]);
  const left: Branch = {
    items: [systemMessage(resources, baseline, new Set(["skill", "instruction"]))],
    listed: baseline,
    view: new Set(baseline),
  };
  const world: ReplayWorld = { resources, left, right: left, branch: "left" };
  checkBranch(world, new Set());
  world.right = { items: [...left.items], listed: new Set(left.listed), view: new Set(left.view) };
  return { world, skill, instruction };
}

function replayHistory(tc: TestCase, hit: (label: (typeof replayLabels)[number]) => void) {
  const { world, skill, instruction } = branchPrefix(tc);
  world.branch = "right";
  const { right } = world;
  const legacy = { role: "custom", customType: "pi-skill-toggle", details: { visible: [] } };
  right.items.push(legacy);
  right.view.clear();
  checkBranch(world, new Set([skill.id, instruction.id]));
  hit("latest-legacy-note");
  const patch = new Set([skill.id]);
  right.items.push(systemMessage(world.resources, patch, new Set(["skill"])));
  applySelection(right.listed, skill.id, true);
  applySelection(right.view, skill.id, true);
  checkBranch(world, new Set([instruction.id]));
  hit("patch-overrides-one-kind");
  compactBranch(right);
  checkBranch(world, new Set([instruction.id]));
  hit("latest-alone");
  world.branch = "left";
  checkBranch(world, new Set());
  hit("branch-diverged");
  const unsent = new Set<ResourcePath>();
  applySelection(unsent, skill.id, true);
  applySelection(unsent, skill.id, false);
  checkBranch(world, unsent);
  hit("toggle-back-without-send");
  stateful.run(tc, replayMachine, world, { stepCount: 5 });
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
  const selectedReader = skillReader(toolOptions[reader]);
  const plan = (desiredHidden: Set<ResourcePath>) =>
    planPrompt({ ...snapshot, reader: selectedReader, resources, desiredHidden });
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
    "replays the latest note and section patch of the checked-out branch after compaction",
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
