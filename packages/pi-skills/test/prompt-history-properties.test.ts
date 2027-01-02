import { join } from "node:path";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import {
  buildSystemPromptSections,
  diffSystemPromptSections,
} from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import type { ToggleValue } from "../resources.ts";
import { workspace } from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import type { FakeHost } from "./support/host.ts";
import { assistantMessage, skill, systemMessage, userMessage } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const models = ["scripted", "scripted-v2", "another"] as const;
type TurnStep = "answer" | "toggle skill" | "toggle rules" | "truncate" | (typeof models)[number];

function inventory(w: Workspace, skills: number, instructions: number) {
  const skillSlots = [
    skill(join(w.cwd, "alpha & <b>/SKILL.md"), { name: "alpha", description: 'Alpha "skill"' }),
    skill(join(w.cwd, ".pi/skills/tools/gamma/SKILL.md")),
    skill(join(w.cwd, 'A "B"/SKILL.md'), { name: "Zoo" }),
  ].map((item, i) => ({ bit: 1 << (i * 2), item }));
  const instructionSlots = [
    { path: join(w.cwd, "AGENTS.md"), content: "Be careful \n\n  keep whitespace  \n" },
    { path: join(w.cwd, "teams/é/nested/AGENTS.md"), content: "Team" },
    { path: join(w.agentDir, "AGENTS.md"), content: "Shared & local" },
  ].map((item, i) => ({ bit: 2 << (i * 2), item }));
  return {
    skills: skillSlots.filter((_, i) => (skills & (1 << i)) !== 0),
    instructions: instructionSlots.filter((_, i) => (instructions & (1 << i)) !== 0),
  };
}
type Inventory = ReturnType<typeof inventory>;

function expectTurn(host: FakeHost, store: MemoryStore, items: Inventory, allowed: number) {
  const choices = (bit: number): ToggleValue => ((allowed & bit) === 0 ? "disabled" : "enabled");
  store.state = overrides([
    ...items.skills.map(({ bit, item }) => [item.filePath, choices(bit)] as const),
    ...items.instructions.map(({ bit, item }) => [item.path, choices(bit)] as const),
  ]);
  const unmanagedNestedInstruction = 8;
  const visible = (bit: number) => bit === unmanagedNestedInstruction || (allowed & bit) !== 0;
  const skills = items.skills.filter(({ bit }) => visible(bit)).map(({ item }) => item);
  const contextFiles = items.instructions.filter(({ bit }) => visible(bit)).map(({ item }) => item);
  host.options.skills = items.skills.map(({ item }) => item);
  host.options.contextFiles = items.instructions.map(({ item }) => item);
  const entries = host.entries;
  const actual = host.prompt();
  expect(actual.result).toBeUndefined();
  expect(actual.options.skills).toStrictEqual(skills);
  expect(actual.options.contextFiles).toStrictEqual(contextFiles);
  expect(host.entries).toStrictEqual(entries);
  const previous = getCurrentSystemMessage(
    host.manager.buildSessionProjection().messages,
  )?.sections;
  const patch = diffSystemPromptSections(previous ?? {}, buildSystemPromptSections(actual.options));
  if (patch !== undefined) {
    host.record(systemMessage(patch));
  }
  const desired = buildSystemPromptSections({ ...host.options, skills, contextFiles });
  expect(
    getCurrentSystemMessage(host.manager.buildSessionProjection().messages)?.sections,
  ).toStrictEqual(desired);
  const projectedEntries = host.entries;
  const repeat = host.prompt();
  expect(repeat.result).toBeUndefined();
  expect(repeat.options.skills).toStrictEqual(skills);
  expect(repeat.options.contextFiles).toStrictEqual(contextFiles);
  expect(host.entries).toStrictEqual(projectedEntries);
  expect(
    diffSystemPromptSections(desired, buildSystemPromptSections(repeat.options)),
  ).toBeUndefined();
  expect(store.writes).toStrictEqual([]);
}

function recordAnsweredTurn(host: FakeHost, store: MemoryStore, items: Inventory, allowed: number) {
  expectTurn(host, store, items, allowed);
  host.record(userMessage("Next turn."));
  host.record(assistantMessage({ model: host.options.model?.id ?? models[0] }));
}

function expectTurnHistory(w: Workspace, initial: number, steps: ReadonlyArray<TurnStep>) {
  using hosts = fakeHosts();
  const store = new MemoryStore();
  const host = hosts.create(w.cwd, { store });
  host.start();
  const items = inventory(w, 1, 1);
  const first = host.record(userMessage("History starts here."));
  let allowed = initial;
  for (const step of steps) {
    switch (step) {
      case "toggle skill": {
        allowed ^= 1;
        break;
      }
      case "toggle rules": {
        allowed ^= 2;
        break;
      }
      case "answer": {
        recordAnsweredTurn(host, store, items, allowed);
        break;
      }
      case "truncate": {
        host.manager.branch(first);
        break;
      }
      case "scripted":
      case "scripted-v2":
      case "another": {
        host.options.model = { id: step, name: step, provider: "skills-e2e" };
        host.manager.appendModelChange("skills-e2e", step);
        break;
      }
    }
  }
}

const branchOperation = record({
  action: sampledFrom(["main", "fork", "prune", "plan", "plan", "plan"] as const),
  desired: integers({ minValue: 0, maxValue: 63 }),
  reader: booleans(),
});
type BranchOperation = {
  action: "main" | "fork" | "prune" | "plan";
  desired: number;
  reader: boolean;
};

function seedDivergentHistory(host: FakeHost) {
  const { manager } = host;
  const root = host.record(userMessage("Shared root."));
  const main = manager.appendCustomMessageEntry("skills", "Old allow-all note.", false);
  const mainUser = host.record(userMessage("Main history."));
  manager.branch(root);
  const fork = manager.appendCustomMessageEntry(
    "pi-skill-toggle",
    [{ type: "text", text: "Old deny-all note." }],
    false,
  );
  const forkUser = host.record(userMessage("Fork history."));
  manager.appendCustomMessageEntry("other-extension", "Unrelated custom content.", false);
  host.start({ manager });
  return { mainUser, forkUser, legacyIds: new Set([main, fork]) };
}

function expectLegacyNotesOmitted(host: FakeHost, legacyIds: ReadonlySet<string>) {
  const { manager } = host;
  const { entries, messages } = manager.buildSessionProjection();
  const obsolete = new Set(
    entries
      .filter(({ sourceEntry }) => legacyIds.has(sourceEntry.id))
      .flatMap((entry) => entry.messages),
  );
  const handler = host.handlers.context_with_system;
  if (handler === undefined) {
    throw new Error("Expected legacy history to register a context filter");
  }
  const result = handler({ type: "context_with_system", messages });
  expect(result).toStrictEqual(
    obsolete.size === 0
      ? undefined
      : { messages: messages.filter((message) => !obsolete.has(message)) },
  );
  expect(manager.buildSessionProjection().messages).toStrictEqual(messages);
}

function expectBranchHistory(
  w: Workspace,
  items: Inventory,
  steps: ReadonlyArray<BranchOperation>,
) {
  using hosts = fakeHosts();
  const store = new MemoryStore();
  const host = hosts.create(w.cwd, { store });
  const { manager } = host;
  const { mainUser, forkUser, legacyIds } = seedDivergentHistory(host);
  let branchUser = forkUser;
  for (const { action, desired, reader } of steps) {
    switch (action) {
      case "main": {
        manager.branch(mainUser);
        branchUser = mainUser;
        break;
      }
      case "fork": {
        manager.branch(forkUser);
        branchUser = forkUser;
        break;
      }
      case "prune": {
        manager.appendCompaction("Pruned prefix.", branchUser, 100);
        break;
      }
      case "plan": {
        break;
      }
    }
    host.options.selectedTools = reader ? ["read"] : ["edit"];
    expectTurn(host, store, items, desired);
    expectLegacyNotesOmitted(host, legacyIds);
  }
}

describe("Visibility across Pi prompt histories", () => {
  test("follows live choices after toggles, switch-away-and-back, a model switch, and history truncation", () => {
    using w = workspace();
    expectTurnHistory(w, 2, [
      "answer",
      "toggle skill",
      "answer",
      models[1],
      models[0],
      "toggle rules",
      "answer",
      models[2],
      "answer",
      "truncate",
      "toggle skill",
      "answer",
      "answer",
    ]);
  });

  test("replays only current choices under interleaved turn events", () => {
    using w = workspace();
    assertHegel(propertySettings(35), (tc) => {
      const initial = tc.draw(sampledFrom([0, 1, 2, 3]), "initial visible mask");
      const steps = tc.draw(
        arrays(
          sampledFrom<TurnStep>(["toggle skill", "toggle rules", "answer", "truncate", ...models]),
          { maxSize: 12 },
        ),
        "events",
      );
      expectTurnHistory(w, initial, ["answer", ...steps, "answer"]);
    });
  });

  test("filters old overrides without losing live sections on divergent branches or after pruning", () => {
    using w = workspace();
    expectBranchHistory(w, inventory(w, 7, 7), [
      { action: "main", desired: 63, reader: true },
      { action: "plan", desired: 42, reader: true },
      { action: "fork", desired: 42, reader: false },
      { action: "prune", desired: 21, reader: true },
      { action: "main", desired: 21, reader: true },
    ]);
  });

  test("keeps visibility independent of old overrides across varying inventories, branch checkouts, pruning and replanning", () => {
    using w = workspace();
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
      expectBranchHistory(w, inventory(w, skills, instructions), steps);
    });
  });
});
