import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { promptSnapshot } from "../prompt-epoch.ts";
import type { Epoch, ProjectedEntry, TranscriptMessage } from "../prompt-epoch.ts";
import {
  alpha,
  alphaPath,
  alphaXml,
  catalog,
  catalogSection,
  contextSection,
  cwd,
  denyRules,
  entry,
  header,
  ids,
  note,
  plan,
  preview,
  readHint,
  recorded,
  revert,
  rules,
  rulesXml,
  row,
  select,
} from "./prompt-fixtures.ts";
import {
  assistantMessage,
  customMessage,
  promptOptions,
  skill,
  systemMessage,
} from "./support/inputs.ts";

const skillBit = 1;
const rulesBit = 2;
const both = 3;
const grantSkill = `Enabled skills:\n${catalog(readHint, alphaXml)}`;

const alphaSlot = { bit: skillBit, resource: alpha, xml: alphaXml };
const rulesSlot = { bit: rulesBit, resource: rules, xml: rulesXml };
const zooSlot = {
  bit: 4,
  resource: row("skill", '/opt/A "B"/SKILL.md', "Zoo", 'Use "Zoo"'),
  xml: `  <skill>
    <name>Zoo</name>
    <description>Use &quot;Zoo&quot;</description>
    <location>/opt/A &quot;B&quot;/SKILL.md</location>
  </skill>`,
};
const gammaSlot = {
  bit: 8,
  resource: row("skill", "/work/.pi/skills/tools/gamma/SKILL.md", "gamma", "Nested"),
  xml: `  <skill>
    <name>gamma</name>
    <description>Nested</description>
    <location>/work/.pi/skills/tools/gamma/SKILL.md</location>
  </skill>`,
};
const sharedSlot = {
  bit: 16,
  resource: row(
    "instruction",
    "/opt/Shared & local/AGENTS.md",
    "/opt/Shared & local/AGENTS.md",
    "Shared",
  ),
  xml: '<project_instructions path="/opt/Shared & local/AGENTS.md">\nShared\n</project_instructions>',
};
const teamSlot = {
  bit: 32,
  resource: row(
    "instruction",
    "/work/teams/é/nested/AGENTS.md",
    "/work/teams/é/nested/AGENTS.md",
    "Team",
  ),
  xml: '<project_instructions path="/work/teams/é/nested/AGENTS.md">\nTeam\n</project_instructions>',
};
const skillSlots = [alphaSlot, gammaSlot, zooSlot];
const instructionSlots = [rulesSlot, teamSlot, sharedSlot];
const adviceOrder = [sharedSlot, rulesSlot, teamSlot, zooSlot, alphaSlot, gammaSlot];

function inventory(skills: number, instructions: number) {
  const skillEntries = skillSlots.filter((_, index) => (skills & (1 << index)) !== 0);
  const instructionEntries = instructionSlots.filter(
    (_, index) => (instructions & (1 << index)) !== 0,
  );
  const inPromptOrder = [...instructionEntries, ...skillEntries];
  const skillMask = skillEntries.reduce((mask, slot) => mask + slot.bit, 0);
  const instructionMask = instructionEntries.reduce((mask, slot) => mask + slot.bit, 0);
  const available = skillMask | instructionMask;
  return {
    inPromptOrder,
    skillMask,
    instructionMask,
    available,
    config: {
      rows: inPromptOrder.map(({ resource }) => resource),
      opts: promptOptions(cwd, {
        contextFiles: instructionEntries.map(({ resource }) => ({
          path: resource.path,
          content: resource.body,
        })),
        skills: skillEntries.map(({ resource }) =>
          skill(resource.path, { name: resource.name, description: resource.body }),
        ),
      }),
    },
  };
}

const original = inventory(1, 1);

type Slot = (typeof adviceOrder)[number];

function members(mask: number, order: ReadonlyArray<Slot>) {
  return order.filter(({ bit }) => (mask & bit) !== 0);
}

function hiddenPaths(state: Branch, visible: number) {
  return ids(
    ...members(state.inventory.available & ~visible, state.inventory.inPromptOrder).map(
      ({ resource }) => resource.path,
    ),
  );
}

function expectedSections(state: Branch, visible: number) {
  const { inPromptOrder, skillMask, instructionMask } = state.inventory;
  const skills = members(visible & skillMask, inPromptOrder).map(({ xml }) => xml);
  const instructions = members(visible & instructionMask, inPromptOrder).map(({ xml }) => xml);
  return {
    skills: skills.length === 0 ? null : catalogSection(readHint, ...skills),
    project_context: instructions.length === 0 ? null : contextSection(...instructions),
  };
}

function expectedAdvice(grants: ReadonlyArray<Slot>, denials: ReadonlyArray<Slot>) {
  if (grants.length + denials.length === 0) {
    return revert;
  }
  const disabledSkills = denials.flatMap(({ resource }) =>
    resource.kind === "skill" ? [resource.name] : [],
  );
  const disabledInstructions = denials.flatMap(({ resource }) =>
    resource.kind === "instruction" ? [resource.path] : [],
  );
  const skillXml = grants.flatMap(({ resource, xml }) => (resource.kind === "skill" ? [xml] : []));
  const instructionXml = grants.flatMap(({ resource, xml }) =>
    resource.kind === "instruction" ? [xml] : [],
  );
  return [
    header,
    ...(disabledSkills.length === 0
      ? []
      : [
          `Disabled skills (do not load unless the user invokes /skill:<name>): ${disabledSkills.join(", ")}`,
        ]),
    ...(disabledInstructions.length === 0
      ? []
      : [`Disabled instructions (disregard): ${disabledInstructions.join(", ")}`]),
    ...(skillXml.length === 0 ? [] : ["Enabled skills:", catalog(readHint, ...skillXml)]),
    ...(instructionXml.length === 0 ? [] : ["Enabled instructions:", ...instructionXml]),
  ].join("\n");
}

type Branch = {
  inventory: ReturnType<typeof inventory>;
  messages: Array<TranscriptMessage>;
  listed: number | undefined;
  overrides: number;
  noteVisible: number;
  lastAdvice: string | undefined;
  desired: number;
};

function branch(desired: number, items = original): Branch {
  return {
    inventory: items,
    messages: [],
    listed: undefined,
    overrides: 0,
    noteVisible: 0,
    lastAdvice: undefined,
    desired,
  };
}

function effective(state: Branch) {
  return ((state.listed ?? 0) & ~state.overrides) | (state.noteVisible & state.overrides);
}

function expectView(state: Branch, entries: ReadonlyArray<ProjectedEntry>, epoch: Epoch) {
  const snapshot = promptSnapshot(
    { messages: state.messages, entries },
    state.inventory.config.rows,
  );
  expect(snapshot.epoch).toBe(epoch);
  expect([...snapshot.view]).toStrictEqual(
    members(effective(state), state.inventory.inPromptOrder).map(({ resource }) => resource.path),
  );
  const { skills, project_context } = expectedSections(state, state.listed ?? 0);
  expect(snapshot.sections).toStrictEqual({
    ...(skills === null ? null : { skills }),
    ...(project_context === null ? null : { project_context }),
  });
}

function writeMembership(state: Branch, listed: number) {
  const first = state.listed === undefined;
  const changed = (state.listed ?? 0) ^ listed;
  if (first || changed !== 0) {
    const { skills, project_context } = expectedSections(state, listed);
    const sections: Record<string, string | null> = {};
    if (first || (changed & state.inventory.skillMask) !== 0) {
      sections.skills = skills;
      state.overrides &= ~state.inventory.skillMask;
    }
    if (first || (changed & state.inventory.instructionMask) !== 0) {
      sections.project_context = project_context;
      state.overrides &= ~state.inventory.instructionMask;
    }
    state.messages.push(systemMessage(sections));
  }
  state.listed = listed;
}

function nextListing(state: Branch, epoch: Epoch, refreshSkills: boolean) {
  if (epoch === "frozen") {
    const prior = state.listed ?? 0;
    return refreshSkills
      ? (prior & state.inventory.instructionMask) | (state.desired & state.inventory.skillMask)
      : prior;
  }
  return state.desired;
}

function expectTurn(
  state: Branch,
  epoch: Epoch,
  entries: ReadonlyArray<ProjectedEntry> = [],
  refreshSkills = false,
) {
  expectView(state, entries, epoch);
  const listed = nextListing(state, epoch, refreshSkills);
  const grants = state.desired & ~listed;
  const denials = listed & ~state.desired;
  const delta = grants | denials;
  const enabled = members(grants, adviceOrder);
  const disabled = members(denials, adviceOrder);
  const wording = expectedAdvice(enabled, disabled);
  const needsAdvice =
    delta === 0
      ? state.lastAdvice !== undefined && state.lastAdvice !== revert
      : state.lastAdvice !== wording || ((effective(state) ^ state.desired) & delta) !== 0;
  const hidden = hiddenPaths(state, state.desired);
  const result = plan(state.messages, hidden, {
    ...state.inventory.config,
    refreshSkills,
    entries,
  });
  expect(result).toStrictEqual({
    hidden: hiddenPaths(state, listed),
    changes: {
      enabled: enabled.map(({ resource }) => resource),
      disabled: disabled.map(({ resource }) => resource),
    },
    note: needsAdvice ? expectedNote(state, wording, delta) : undefined,
  });
  writeMembership(state, listed);
  if (needsAdvice) {
    state.messages.push(recorded(result.note));
    state.noteVisible = state.desired;
    state.overrides = state.inventory.available;
    state.lastAdvice = wording;
  }
  expect(effective(state)).toBe(state.desired);
  return hidden;
}

function expectedNote(state: Branch, wording: string, delta: number) {
  const visible = members(state.desired, state.inventory.inPromptOrder)
    .map(({ resource }) => resource.path)
    .toSorted();
  const previews = {
    ...((delta & state.inventory.skillMask) === 0 ? null : { skill: preview }),
    ...((delta & state.inventory.instructionMask) === 0 ? null : { instruction: preview }),
  };
  return note(wording, visible, delta === 0 ? undefined : previews);
}

const modelChoices = [
  { provider: "p", id: "m" },
  { provider: "p", id: "n" },
  { provider: "q", id: "m" },
] as const;
type Model = (typeof modelChoices)[number];
type Step = "toggle skill" | "toggle rules" | "answer" | "truncate" | Model;

function expectQuietAfterAnswer(
  state: Branch,
  hidden: ReturnType<typeof ids>,
  entries: ReadonlyArray<ProjectedEntry>,
) {
  expectView(state, entries, "frozen");
  expect(plan(state.messages, hidden, { ...state.inventory.config, entries }).note).toBeUndefined();
}

function turnEpoch(
  state: Branch,
  selected: Model | undefined,
  answeredWith: Model | undefined,
): Epoch {
  if (state.listed === undefined) {
    return "initial";
  }
  return selected && answeredWith && selected !== answeredWith ? "model-change" : "frozen";
}

function expectTurnHistory(initial: number, steps: ReadonlyArray<Step>) {
  const state = branch(initial);
  let entries: Array<ProjectedEntry> = [];
  let selected: Model | undefined;
  let answeredWith: Model | undefined;
  for (const step of steps) {
    switch (step) {
      case "toggle skill": {
        state.desired ^= skillBit;
        break;
      }
      case "toggle rules": {
        state.desired ^= rulesBit;
        break;
      }
      case "truncate": {
        entries = [];
        state.messages = state.messages.filter(
          ({ role }) => role === "system" || role === "custom",
        );
        selected = undefined;
        answeredWith = undefined;
        break;
      }
      case "answer": {
        const epoch = turnEpoch(state, selected, answeredWith);
        const hidden = expectTurn(state, epoch, entries);
        answeredWith = selected ?? modelChoices[0];
        const answer = assistantMessage({
          provider: answeredWith.provider,
          model: answeredWith.id,
        });
        entries.push(entry({ type: "message", message: answer }));
        state.messages.push(answer);
        expectQuietAfterAnswer(state, hidden, entries);
        break;
      }
      default: {
        selected = step;
        entries.push(select(step.provider, step.id));
      }
    }
  }
}

function expectSettled(state: Branch, desired = state.desired, refreshSkills = false) {
  state.desired = desired;
  const hidden = expectTurn(state, "frozen", [], refreshSkills);
  expectView(state, [], "frozen");
  expect(
    plan(state.messages, hidden, { ...state.inventory.config, refreshSkills }).note,
  ).toBeUndefined();
}

function branchPrefix() {
  const main = branch(rulesBit);
  writeMembership(main, rulesBit);
  expectSettled(main, both, true);
  expectSettled(main, rulesBit, true);
  expectSettled(main, both);
  const fork: Branch = {
    ...main,
    desired: skillBit,
    noteVisible: skillBit,
    overrides: both,
    lastAdvice: `${header}\n${denyRules}\n${grantSkill}`,
    messages: [
      ...main.messages,
      customMessage(
        "pi-skill-toggle",
        { visible: [alphaPath] },
        `${header}\n${denyRules}\n${grantSkill}`,
      ),
    ],
  };
  expectSettled(fork);
  writeMembership(fork, both);
  expectView(fork, [], "frozen");
  prune(fork);
  expectSettled(fork);
  expectSettleWithoutReplay(fork);
  expectView(main, [], "frozen");
  expectSettled(main, rulesBit);
  expectSettled(main, both);
  expectSettled(main, both, true);
  return { main, fork };
}

function prune(state: Branch) {
  const latestNote = state.messages.findLastIndex(({ role }) => role === "custom");
  state.messages = state.messages.filter(({ role }, i) => role !== "custom" || i === latestNote);
}

const branchStep = sampledFrom(["main", "fork", "prune", "plan", "plan", "plan"] as const);
const branchOperation = record({
  action: branchStep,
  desired: integers({ minValue: 0, maxValue: 63 }),
  refresh: booleans(),
});
type BranchOperation = {
  action: "main" | "fork" | "prune" | "plan";
  desired: number;
  refresh: boolean;
};

function expectBranchHistory(
  items: ReturnType<typeof inventory>,
  steps: ReadonlyArray<BranchOperation>,
) {
  const main = branch(items.available, items);
  writeMembership(main, items.instructionMask);
  expectSettled(main);
  const fork = { ...main, messages: [...main.messages] };
  expectSettled(fork, items.skillMask);
  let active = main;
  for (const step of steps) {
    switch (step.action) {
      case "main": {
        active = main;
        expectSettleWithoutReplay(active);
        break;
      }
      case "fork": {
        active = fork;
        expectSettleWithoutReplay(active);
        break;
      }
      case "prune": {
        prune(active);
        expectSettleWithoutReplay(active);
        break;
      }
      case "plan": {
        expectSettled(active, step.desired & items.available, step.refresh);
      }
    }
  }
}

function expectSettleWithoutReplay(state: Branch) {
  expectView(state, [], "frozen");
  const hidden = hiddenPaths(state, state.desired);
  expect(plan(state.messages, hidden, state.inventory.config).note).toBeUndefined();
}

describe("Visibility across projected histories", () => {
  test("converges after toggles, switch-away-and-back, a real switch, and history truncation", () => {
    expectTurnHistory(rulesBit, [
      "answer",
      "toggle skill",
      "answer",
      modelChoices[1],
      modelChoices[0],
      "toggle rules",
      "answer",
      modelChoices[2],
      "answer",
      "truncate",
      "toggle skill",
      "answer",
      "answer",
    ]);
  });

  test("keeps desired, listed, and effective visibility separate under interleaved turn events", () => {
    assertHegel(propertySettings(35), (tc) => {
      const initial = tc.draw(sampledFrom([0, 1, 2, 3]), "initial visible mask");
      const steps = tc.draw(
        arrays(
          sampledFrom<Step>([
            "toggle skill",
            "toggle rules",
            "answer",
            "truncate",
            ...modelChoices,
          ]),
          { maxSize: 12 },
        ),
        "events",
      );
      expectTurnHistory(initial, ["answer", ...steps, "answer"]);
    });
  });

  test("preserves full advice through native refresh, divergent checkout, a skills-only patch and note pruning", () => {
    const { fork, main } = branchPrefix();
    expectSettleWithoutReplay(fork);
    expectSettleWithoutReplay(main);
  });

  test("keeps visibility independent across varying inventories, branch checkouts, pruning and replanning", () => {
    assertHegel(propertySettings(25), (tc) => {
      const skills = tc.draw(integers({ minValue: 0, maxValue: 7 }), "skill inventory mask");
      const instructions = tc.draw(
        integers({ minValue: 0, maxValue: 7 }),
        "instruction inventory mask",
      );
      const steps = tc.draw(
        arrays(branchOperation, { minSize: 1, maxSize: 5 }),
        "branch operations",
      );
      expectBranchHistory(inventory(skills, instructions), steps);
    });
  });
});
