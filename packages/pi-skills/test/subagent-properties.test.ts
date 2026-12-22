import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { registerPiSkills } from "../index";
import type { ToggleHandlers } from "../index";
import { registerSession, sessionPolicy, unregisterSession } from "../session-registry";
import type { SessionPolicy } from "../session-registry";
import { ToggleStateUnavailable } from "../state";
import {
  fileChoices,
  fixtureResource,
  fixtureSkill,
  withPolicyDirectory,
} from "./policy-property-fixture";

const registryKey = Symbol.for("pi-skills.sessions");
const rootId = "0199aaaa-0000-7000-8000-000000000001";
const middleId = "0199aaaa-0000-7000-8000-000000000002";
const leafId = "0199aaaa-0000-7000-8000-000000000003";
const refusedLoad = Result.fail(
  new ToggleStateUnavailable("load", "/fixture/state.json", "EACCES", new Error("fixture")),
);

async function isolatedRegistry(run: () => void | Promise<void>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, registryKey);
  Reflect.deleteProperty(globalThis, registryKey);
  try {
    await run();
  } finally {
    if (previous === undefined) {
      Reflect.deleteProperty(globalThis, registryKey);
    } else {
      Object.defineProperty(globalThis, registryKey, previous);
    }
  }
}

function actor(cwd: string, id: string, parent: string | undefined, skills: ReadonlyArray<Skill>) {
  const handlers: Partial<ToggleHandlers> = {};
  let sessionId = id;
  let enabled = new Set<string>();
  let failing = false;
  let writes = 0;
  const current = () =>
    fileChoices(
      skills.map(({ name, filePath }) => [filePath, enabled.has(name) ? "enabled" : "disabled"]),
    );
  registerPiSkills(
    {
      on: <K extends keyof ToggleHandlers>(key: K, handler: ToggleHandlers[K]) => {
        handlers[key] = handler;
      },
      registerCommand: () => undefined,
      getCommands: () => [],
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
    },
    {
      load: () => (failing ? refusedLoad : Result.succeed(current())),
      set: () => {
        writes += 1;
        return Result.succeed(current());
      },
    },
    () => undefined,
  );
  const ctx = {
    cwd,
    model: undefined,
    ui: { notify: () => undefined },
    sessionManager: {
      getSessionId: () => sessionId,
      getHeader: () => (parent === undefined ? null : { parentSession: parent }),
      buildSessionProjection: () => ({ messages: [], entries: [] }),
    },
  };
  return {
    start(nextId: string) {
      sessionId = nextId;
      handlers.session_start?.({ type: "session_start", reason: "new" }, ctx);
    },
    set(names: ReadonlyArray<string>, fault = false) {
      enabled = new Set(names);
      failing = fault;
    },
    prompt() {
      const options = { cwd, sections: {}, skills: [...skills], contextFiles: [] };
      handlers.before_agent_start?.({ systemPrompt: "base", systemPromptOptions: options }, ctx);
      return options.skills.map(({ name }) => name);
    },
    input(text: string, source: Parameters<ToggleHandlers["input"]>[0]["source"]) {
      handlers.input?.({ text, source }, ctx);
    },
    async read(path: string) {
      return handlers.tool_call?.({ toolName: "read", input: { path } }, ctx);
    },
    close: () => handlers.session_shutdown?.(),
    writes: () => writes,
  };
}

const makeSkills = (root: string, names: ReadonlyArray<string>) =>
  names.map((name) => fixtureSkill(fixtureResource(join(root, name, "SKILL.md"), "skill", name)));
const reference = ({ filePath }: Skill) => join(dirname(filePath), "references/detail.md");
const skillPair = ["alpha", "beta"] as const;
const manualActions = ["interactive", "rpc", "extension", "plain-text", "policy"] as const;

type ManualAction = (typeof manualActions)[number];
type ManualWorld = {
  main: ReturnType<typeof actor>;
  skills: ReadonlyArray<Skill>;
  invoked: Set<string>;
  enabled: Array<string>;
};

async function runManualAction(world: ManualWorld, action: ManualAction, name: string) {
  if (action === "policy") {
    world.enabled = world.enabled.includes(name) ? [] : [name];
    world.main.set(world.enabled);
  } else if (action === "plain-text") {
    world.main.input(`show me /skill:${name}`, "interactive");
  } else {
    world.main.input(` /skill:${name} inspect `, action);
    if (action !== "extension") {
      world.invoked.add(name);
    }
  }
  assert.deepEqual(world.main.prompt(), world.enabled);
  for (const skill of world.skills) {
    const allowed = world.invoked.has(skill.name) || world.enabled.includes(skill.name);
    assert.equal((await world.main.read(reference(skill))) === undefined, allowed, skill.name);
  }
  assert.equal(world.main.writes(), 0);
}

async function manualHistory(
  tc: TestCase,
  root: string,
  hit: (label: "uninvoked-extension-input" | "policy-re-disabled" | "replacement-session") => void,
) {
  const skills = makeSkills(root, skillPair);
  const name = tc.draw(sampledFrom(skillPair));
  const main = actor(root, rootId, undefined, skills);
  const child = actor(root, leafId, middleId, skills);
  const world: ManualWorld = { main, skills, invoked: new Set<string>(), enabled: [] };
  child.prompt();
  child.input(`/skill:${name}`, "interactive");
  for (const skill of skills) {
    const refusal = await child.read(reference(skill));
    assert.equal(refusal?.block, true, "child input with no parent policy");
  }
  assert.equal(child.writes(), 0);
  await runManualAction(world, "extension", name);
  hit("uninvoked-extension-input");
  await runManualAction(world, tc.draw(sampledFrom(["interactive", "rpc"])), name);
  await runManualAction(world, "policy", name);
  await runManualAction(world, "policy", name);
  hit("policy-re-disabled");
  await stateful.runAsync(
    tc,
    {
      rules: {
        act: async (step, state) => {
          await runManualAction(
            state,
            step.draw(sampledFrom(manualActions)),
            step.draw(sampledFrom(skillPair)),
          );
        },
      },
    },
    world,
    { stepCount: 4 },
  );
  main.set([]);
  main.start(rootId);
  for (const skill of skills) {
    assert.equal((await main.read(reference(skill))) === undefined, world.invoked.has(skill.name));
  }
  main.start(middleId);
  for (const skill of skills) {
    const refusal = await main.read(reference(skill));
    assert.equal(refusal?.block, true, "changed session has no waiver");
  }
  main.close();
  const replacement = actor(root, middleId, undefined, skills);
  replacement.prompt();
  for (const skill of skills) {
    const refusal = await replacement.read(reference(skill));
    assert.equal(refusal?.block, true, "new session has no waiver");
  }
  hit("replacement-session");
}

type FamilyState = { active: boolean; failing: boolean; enabled: boolean };
type FamilyWorld = {
  ancestor: ReturnType<typeof actor>;
  parent: ReturnType<typeof actor>;
  leaf: ReturnType<typeof actor>;
  ancestorSkills: ReadonlyArray<Skill>;
  leafSkills: ReadonlyArray<Skill>;
  top: FamilyState;
  middle: FamilyState;
  leafEnabled: boolean;
};

function familyWorld(root: string, leafEnabled: boolean): FamilyWorld {
  const ancestorSkills = makeSkills(join(root, "ancestor"), ["mirror"]);
  const parentSkills = makeSkills(join(root, "parent"), ["mirror"]);
  const leafSkills = makeSkills(join(root, "leaf"), ["mirror", "leaf-only"]);
  const ancestor = actor(root, rootId, undefined, ancestorSkills);
  const parent = actor(root, middleId, rootId, parentSkills);
  const leaf = actor(root, leafId, middleId, leafSkills);
  leaf.set(leafEnabled ? ["mirror", "leaf-only"] : []);
  return {
    ancestor,
    parent,
    leaf,
    ancestorSkills,
    leafSkills,
    top: { active: true, failing: false, enabled: true },
    middle: { active: true, failing: false, enabled: false },
    leafEnabled,
  };
}

async function checkLeaf(world: FamilyWorld) {
  const chain = world.middle.active ? [world.top, world.middle] : [];
  const known = chain.find((node) => node.active && !node.failing)?.enabled ?? world.leafEnabled;
  const desired = [known, world.leafEnabled];
  assert.deepEqual(
    world.leaf.prompt(),
    world.leafSkills.filter((_, i) => desired[i] === true).map(({ name }) => name),
    "live inherited prompt",
  );
  const mirror = world.leafSkills[0];
  assert.ok(mirror);
  assert.equal((await world.leaf.read(reference(mirror))) === undefined, known, "live mirror read");
}

function updateParent(target: ReturnType<typeof actor>, model: FamilyState, wasActive: boolean) {
  target.set(model.enabled ? ["mirror"] : [], model.failing);
  if (model.active && !wasActive) {
    target.prompt();
  } else if (!model.active && wasActive) {
    target.close();
  }
}

const familyMachine: stateful.StateMachine<FamilyWorld> = {
  rules: {
    changeAncestor: (tc, world) => {
      const wasActive = world.top.active;
      world.top = {
        active: tc.draw(booleans()),
        failing: tc.draw(booleans()),
        enabled: tc.draw(booleans()),
      };
      updateParent(world.ancestor, world.top, wasActive);
    },
    changeParent: (tc, world) => {
      const wasActive = world.middle.active;
      world.middle = { active: tc.draw(booleans()), failing: false, enabled: tc.draw(booleans()) };
      updateParent(world.parent, world.middle, wasActive);
    },
  },
  invariants: {
    leafFollowsLiveChain: async (_tc, world) => {
      await checkLeaf(world);
    },
  },
};

const familyLabels = [
  "disabled-live-ancestor",
  "grandparent-detached",
  "parent-fault",
  "child-only-fallback",
] as const;

async function familyHistory(
  tc: TestCase,
  root: string,
  hit: (label: (typeof familyLabels)[number]) => void,
) {
  const world = familyWorld(root, tc.draw(booleans(), "child local policy"));
  updateParent(world.ancestor, world.top, false);
  updateParent(world.parent, world.middle, false);
  await checkLeaf(world);
  const childOnly = world.leafSkills[1];
  assert.ok(childOnly);
  assert.equal((await world.leaf.read(reference(childOnly))) === undefined, world.leafEnabled);
  hit("child-only-fallback");
  world.top.enabled = false;
  world.ancestor.set([]);
  await checkLeaf(world);
  hit("disabled-live-ancestor");
  world.top = { active: true, failing: true, enabled: true };
  updateParent(world.ancestor, world.top, true);
  for (const skill of world.ancestorSkills) {
    const refusal = await world.leaf.read(reference(skill));
    assert.equal(refusal?.block, true, "known ancestor path fails closed");
    assert.equal(
      refusal.reason,
      `/skills blocked access to skill "${skill.name}". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.`,
    );
  }
  hit("parent-fault");
  world.top.active = false;
  updateParent(world.ancestor, world.top, true);
  await checkLeaf(world);
  hit("grandparent-detached");
  await stateful.runAsync(tc, familyMachine, world, { stepCount: 2 });
}

const registryResource = { id: "/known", kind: "skill", name: "known" } as const;
const registryLabels = [
  "stale-shutdown",
  "wrong-version",
  "wrong-result-type",
  "throwing-match",
  "malformed-registry",
] as const;
const policy = (owner: number): SessionPolicy => ({
  version: 1,
  match: () => `owner-${owner}`,
  desiredVisible: () => owner % 2 === 0,
});
const brokenCallback = () => {
  throw new Error("fixture callback");
};

function checkForeignEntries(id: string, hit: (label: (typeof registryLabels)[number]) => void) {
  const invalid = { blocked: true };
  Reflect.set(globalThis, registryKey, invalid);
  assert.equal(registerSession(id, policy(0)), false);
  assert.equal(unregisterSession(id, policy(0)), false);
  assert.equal(sessionPolicy(id), undefined);
  assert.equal(Object.getOwnPropertyDescriptor(globalThis, registryKey)?.value, invalid);
  hit("malformed-registry");
  Reflect.set(
    globalThis,
    registryKey,
    new Map([
      [`${id}-version`, { ...policy(0), version: 2 }],
      [`${id}-wrong`, { version: 1, match: () => 43, desiredVisible: () => "yes" }],
      [`${id}-throw`, { version: 1, match: brokenCallback, desiredVisible: brokenCallback }],
    ]),
  );
  assert.equal(sessionPolicy(`${id}-version`), undefined);
  hit("wrong-version");
  assert.equal(sessionPolicy(`${id}-wrong`)?.match("/known"), undefined);
  assert.equal(sessionPolicy(`${id}-wrong`)?.desiredVisible(registryResource), undefined);
  hit("wrong-result-type");
  assert.equal(sessionPolicy(`${id}-throw`)?.match("/known"), "/known");
  assert.equal(sessionPolicy(`${id}-throw`)?.desiredVisible(registryResource), undefined);
  hit("throwing-match");
}

type RegistryAction = { id: string; owner: number; install: boolean };

function applyRegistryAction(
  model: Map<string, number>,
  policies: ReadonlyArray<SessionPolicy>,
  { id, owner, install }: RegistryAction,
) {
  const entry = policies[owner] ?? policy(-1);
  if (install) {
    assert.equal(registerSession(id, entry), true);
    model.set(id, owner);
  } else {
    const ownsId = model.get(id) === owner;
    assert.equal(
      unregisterSession(id, entry),
      ownsId,
      "only the current owner can remove an entry",
    );
    if (ownsId) {
      model.delete(id);
    }
  }
  for (const key of [rootId, middleId]) {
    const active = model.get(key);
    assert.equal(
      sessionPolicy(key)?.match("/known"),
      active === undefined ? undefined : `owner-${active}`,
    );
  }
}

function registryHistory(tc: TestCase, hit: (label: (typeof registryLabels)[number]) => void) {
  const id = tc.draw(sampledFrom([rootId, middleId]));
  checkForeignEntries(id, hit);
  const model = new Map<string, number>();
  const policies = [policy(0), policy(1), policy(2)];
  const first = tc.draw(integers({ minValue: 0, maxValue: 2 }));
  applyRegistryAction(model, policies, { id, owner: first, install: true });
  applyRegistryAction(model, policies, { id, owner: (first + 1) % 3, install: true });
  applyRegistryAction(model, policies, { id, owner: first, install: false });
  hit("stale-shutdown");
  for (const install of tc.draw(arrays(booleans(), { maxSize: 8 }))) {
    const key = tc.draw(sampledFrom([rootId, middleId]));
    const owner = tc.draw(integers({ minValue: 0, maxValue: 2 }));
    applyRegistryAction(model, policies, { id: key, owner, install });
  }
}

const cases = 80;
const timeout = () => propertyTimeout(5000, cases);

describe("subagent policy properties", () => {
  test(
    "invocation waivers follow user input, not child or extension input, without saving",
    async () => {
      await withPolicyDirectory(async (root) =>
        reachRun(
          propertySettings(cases),
          ["uninvoked-extension-input", "policy-re-disabled", "replacement-session"],
          async (tc, hit) => {
            await isolatedRegistry(async () => {
              await manualHistory(tc, root, hit);
            });
          },
        ),
      );
      assert.equal(sessionPolicy(rootId), undefined);
    },
    timeout(),
  );

  test(
    "descendants re-evaluate ancestor policy on every prompt and read",
    async () => {
      await withPolicyDirectory(async (root) =>
        reachRun(propertySettings(cases), familyLabels, async (tc, hit) => {
          await isolatedRegistry(async () => {
            await familyHistory(tc, root, hit);
          });
        }),
      );
      assert.equal(sessionPolicy(leafId), undefined);
    },
    timeout(),
  );

  test(
    "registry histories contain bad entries and stale owner removals",
    async () => {
      await reachRun(propertySettings(cases), registryLabels, async (tc, hit) => {
        await isolatedRegistry(async () => {
          registryHistory(tc, hit);
        });
      });
      assert.equal(sessionPolicy(middleId), undefined);
    },
    timeout(),
  );
});
