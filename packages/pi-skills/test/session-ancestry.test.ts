import { basename, dirname, join } from "node:path";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { normalizeBuildSystemPromptOptions } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import { registerSession, unregisterSession } from "../session-registry.ts";
import type { SessionPolicy } from "../session-registry.ts";
import { adviceHeader, expectReads, loadFailure, refusal } from "./session-expectations.ts";
import { workspace, writeFile, writeInstruction, writeSkill } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { assistantMessage, sessionManager, systemMessage } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const deployBlocked = refusal('skill "deploy"');

function classifiedManager(cwd: string, parent: string | undefined, header: "missing" | "present") {
  const parentSession = parent === "offline-parent" ? `${basename(dirname(cwd))}-offline` : parent;
  const manager = sessionManager(cwd, parentSession === undefined ? {} : { parentSession });
  const missing =
    header === "missing" ? vi.spyOn(manager, "getHeader").mockReturnValue(null) : undefined;
  return { manager, [Symbol.dispose]: () => missing?.mockRestore() };
}

const classifications = [
  { label: "no header", parent: undefined, header: "missing", expected: undefined },
  { label: "no parent", parent: undefined, header: "present", expected: undefined },
  { label: "an empty parent", parent: "", header: "present", expected: undefined },
  {
    label: "an absolute parent file",
    parent: "/sessions/previous",
    header: "present",
    expected: undefined,
  },
  {
    label: "a relative parent JSONL file",
    parent: "previous.jsonl",
    header: "present",
    expected: undefined,
  },
  {
    label: "an unregistered parent ID",
    parent: "offline-parent",
    header: "present",
    expected: deployBlocked,
  },
] as const;

describe("Session-local skill access and ancestry", () => {
  test.each(classifications)(
    "classifies $label by manual skill access",
    async ({ parent, header, expected }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const store = new MemoryStore();
      const host = hosts.create(w.cwd, { store });
      const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
      const reference = writeFile(
        join(deploy.baseDir, "references", "steps.md"),
        "Deploy steps.\n",
      );
      using identity = classifiedManager(w.cwd, parent, header);
      host.start({ manager: identity.manager });
      host.options.skills = [deploy];
      expect(host.prompt().options.skills).toStrictEqual([]);
      await expect(host.read(reference)).resolves.toStrictEqual(deployBlocked);

      host.input("/skill:deploy ship it");

      await expect(host.read(reference)).resolves.toStrictEqual(expected);
      expect(host.prompt().options.skills).toStrictEqual([]);
      expect(store.writes).toStrictEqual([]);
    },
  );

  const manualCases = [
    { source: "interactive", first: "alpha", other: "beta" },
    { source: "rpc", first: "beta", other: "alpha" },
  ] as const;

  test.each(manualCases)(
    "keeps a manual $first grant separate from saved choices across $source inputs and session starts",
    async ({ source, first, other }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const store = new MemoryStore();
      const host = hosts.create(w.cwd, { store });
      const id = host.start({ id: `${basename(w.root)}-session` });
      const next = `${basename(w.root)}-next`;
      const invoked = writeSkill(join(w.cwd, first, "SKILL.md"));
      const untouched = writeSkill(join(w.cwd, other, "SKILL.md"));
      const paths = [invoked.filePath, untouched.filePath];
      const bothBlocked = [refusal(`skill "${first}"`), refusal(`skill "${other}"`)];
      host.options.skills = [invoked, untouched];
      expect(host.prompt().options.skills).toStrictEqual([]);

      host.input(`/skill:${first} inspect`, "extension");
      host.input(`show me /skill:${other}`, source);
      await expectReads(host, paths, bothBlocked);
      host.input(` /skill:${first} inspect `, source);
      host.input(`/skill:${other} inspect`, "extension");
      await expectReads(host, paths, [undefined, bothBlocked[1]]);
      expect(host.prompt().options.skills).toStrictEqual([]);

      store.state = overrides([
        [invoked.filePath, "enabled"],
        [untouched.filePath, "enabled"],
      ]);
      await expectReads(host, paths, [undefined, undefined]);
      expect(host.prompt().options.skills).toStrictEqual([invoked, untouched]);
      store.state = overrides([
        [invoked.filePath, "disabled"],
        [untouched.filePath, "disabled"],
      ]);
      host.start({ id, reason: "reload" });
      expect(host.prompt().options.skills).toStrictEqual([]);
      await expectReads(host, paths, [undefined, bothBlocked[1]]);

      const unrelated = hosts.create(w.cwd, { store });
      unrelated.start({ parentSession: `${basename(w.root)}-unregistered` });
      unrelated.options.skills = host.options.skills;
      expect(unrelated.prompt().options.skills).toStrictEqual([]);
      await expectReads(unrelated, paths, bothBlocked);

      host.start({ id: next, reason: "new" });
      await expectReads(host, paths, bothBlocked);
      host.input(`/skill:${first}`, source);
      await expectReads(host, paths, [undefined, bothBlocked[1]]);
      host.shutdown();
      const replacement = hosts.create(w.cwd, { store });
      replacement.start({ id: next });
      replacement.options.skills = host.options.skills;
      expect(replacement.prompt().options.skills).toStrictEqual([]);
      await expectReads(replacement, paths, bothBlocked);
      expect(store.writes).toStrictEqual([]);
    },
  );

  test("filters prompts and guards reads without a session ID when cache debugging is off", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    Object.defineProperty(host.manager, "getSessionId", { value: undefined });
    host.options.skills = [deploy];

    expect(host.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
  });

  test("learns a changed session ID and parent from prompts without a session start", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    const root = hosts.create(w.cwd, {
      store: new MemoryStore(overrides([[deploy.filePath, "enabled"]])),
    });
    const moving = hosts.create(w.cwd, { store: new MemoryStore() });
    const leaf = hosts.create(w.cwd, { store: new MemoryStore() });
    const oldId = moving.start();
    const leafId = leaf.start({ parentSession: oldId });
    for (const host of [root, moving, leaf]) {
      host.options.skills = [deploy];
    }
    expect(root.prompt().options.skills).toStrictEqual([deploy]);
    expect(moving.prompt().options.skills).toStrictEqual([]);
    expect(leaf.prompt().options.skills).toStrictEqual([]);

    moving.manager = sessionManager(w.cwd, { parentSession: root.manager.getSessionId() });
    const newId = moving.manager.getSessionId();
    expect(moving.prompt().options.skills).toStrictEqual([deploy]);
    expect(leaf.prompt().options.skills).toStrictEqual([]);

    leaf.manager = sessionManager(w.cwd, { id: leafId, parentSession: newId });
    expect(leaf.prompt().options.skills).toStrictEqual([deploy]);

    moving.manager = sessionManager(w.cwd, { id: newId });
    expect(moving.prompt().options.skills).toStrictEqual([]);
    expect(leaf.prompt().options.skills).toStrictEqual([]);
  });

  test("drops a manual grant when a read first sees a new session ID", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    host.start();
    host.options.skills = [deploy];
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);

    host.input("/skill:deploy inspect");
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();

    host.manager = sessionManager(w.cwd);
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
  });

  test("leaves Pi's instructions and skills unchanged when there is nothing to hide", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    host.start();
    const contextFiles = [writeInstruction(join(w.cwd, "AGENTS.md"))];
    const skills = [
      writeSkill(join(w.agentDir, "skills/research/SKILL.md"), { sourceInfo: { scope: "user" } }),
    ];
    const options = normalizeBuildSystemPromptOptions({ cwd: w.cwd, contextFiles, skills });
    const original = { ...options };
    const result = host.prompt("Continue.", options);
    expect(result.options.contextFiles).toStrictEqual(original.contextFiles);
    expect(result.options.skills).toStrictEqual(original.skills);
    expect(result.result).toBeUndefined();
  });

  test("drops the old manual grant when an input arrives before the session-start hook", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const deploy = writeSkill(join(w.cwd, "deploy/SKILL.md"));
    const review = writeSkill(join(w.cwd, "review/SKILL.md"));
    host.start();
    host.options.skills = [deploy, review];
    host.prompt();
    host.input("/skill:deploy");
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();
    host.manager = sessionManager(w.cwd);
    host.input("/skill:review");
    await expectReads(host, [deploy.filePath, review.filePath], [deployBlocked, undefined]);
  });

  test("keeps learned ancestry when the next prompt context omits the header method", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy/SKILL.md"));
    const parent = hosts.create(w.cwd, {
      store: new MemoryStore(overrides([[deploy.filePath, "enabled"]])),
    });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    const parentSession = parent.start();
    child.start({ parentSession });
    parent.options.skills = [deploy];
    child.options.skills = [deploy];
    expect(parent.prompt().options.skills).toStrictEqual([deploy]);
    Object.defineProperty(child.manager, "getHeader", { value: undefined });
    expect(child.prompt().options.skills).toStrictEqual([deploy]);
  });

  test("keeps both manually invoked skills readable and refuses the uninvoked skill", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    host.start();
    const alpha = writeSkill(join(w.cwd, "alpha", "SKILL.md"), { disableModelInvocation: true });
    const beta = writeSkill(join(w.cwd, "beta", "SKILL.md"), { disableModelInvocation: true });
    const gamma = writeSkill(join(w.cwd, "gamma", "SKILL.md"), { disableModelInvocation: true });
    const paths = [alpha.filePath, beta.filePath, gamma.filePath];
    const betaBlocked = refusal('skill "beta"');
    const gammaBlocked = refusal('skill "gamma"');
    host.options.skills = [alpha, beta, gamma];
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expectReads(host, paths, [refusal('skill "alpha"'), betaBlocked, gammaBlocked]);

    host.input("/skill:alpha inspect");
    await expectReads(host, paths, [undefined, betaBlocked, gammaBlocked]);
    host.input("/skill:beta inspect");
    await expectReads(host, paths, [undefined, undefined, gammaBlocked]);
    expect(host.prompt().options.skills).toStrictEqual([]);
    expect(store.writes).toStrictEqual([]);
  });

  test("lists and allows a child's mirrored skill after its parent invokes it", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const parentCwd = join(w.cwd, "parent");
    const childCwd = join(w.cwd, "child");
    const parentSkill = writeSkill(join(parentCwd, "deploy", "SKILL.md"));
    const childSkill = writeSkill(join(childCwd, "deploy", "SKILL.md"));
    const store = new MemoryStore();
    const parent = hosts.create(parentCwd, { store });
    const child = hosts.create(childCwd, { store });
    const parentSession = parent.start();
    child.start({ parentSession });
    parent.options.skills = [parentSkill];
    child.options.skills = [childSkill];
    expect(parent.prompt().options.skills).toStrictEqual([]);
    expect(child.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    await expect(child.read(childSkill.filePath)).resolves.toStrictEqual(deployBlocked);

    parent.input("/skill:deploy ship it");

    await expect(child.read(childSkill.filePath)).resolves.toBeUndefined();
    expect(child.prompt()).toMatchObject({ options: { skills: [childSkill] }, result: undefined });
    expect(parent.prompt().options.skills).toStrictEqual([]);
    expect(store.writes).toStrictEqual([]);
  });

  test("uses an exact parent skill before a same-name skill but does not inherit across kinds", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const mirror = writeSkill(join(w.cwd, "alternate", "deploy", "SKILL.md"));
    const exact = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    const differentKind = writeSkill(join(w.cwd, "other", "SKILL.md"));
    const store = new MemoryStore(overrides([[exact.filePath, "enabled"]]));
    const parent = hosts.create(dirname(differentKind.filePath), { store });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    child.start({ parentSession: parent.start() });
    parent.options.skills = [mirror, exact];
    parent.options.contextFiles = [{ path: differentKind.filePath, content: "Other kind." }];
    child.options.skills = [exact, differentKind];
    expect(parent.prompt().options.skills).toStrictEqual([exact]);
    expect(child.prompt().options.skills).toStrictEqual([exact]);
    await expectReads(
      child,
      [exact.filePath, differentKind.filePath],
      [undefined, refusal('skill "other"')],
    );
  });

  test("names the parent's denial before the child's and still checks local policy when the parent allows", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    const variant = writeSkill(join(deploy.baseDir, "variant", "SKILL.md"));
    const parentStore = new MemoryStore();
    const childStore = new MemoryStore();
    const parent = hosts.create(w.cwd, { store: parentStore });
    const child = hosts.create(w.cwd, { store: childStore });
    child.start({ parentSession: parent.start() });
    parent.options.skills = [deploy];
    child.options.skills = [variant];
    expect(parent.prompt().options.skills).toStrictEqual([]);
    expect(child.prompt().options.skills).toStrictEqual([]);

    const childBlocked = refusal('skill "variant"');
    await expect(parent.read(variant.filePath)).resolves.toStrictEqual(deployBlocked);
    await expect(child.read(variant.filePath)).resolves.toStrictEqual(deployBlocked);

    parentStore.state = overrides([[deploy.filePath, "enabled"]]);
    await expect(parent.read(variant.filePath)).resolves.toBeUndefined();
    await expect(child.read(variant.filePath)).resolves.toStrictEqual(childBlocked);

    childStore.state = overrides([[variant.filePath, "enabled"]]);
    await expect(child.read(variant.filePath)).resolves.toBeUndefined();
  });

  test("does not apply a main session's remembered grant after it becomes a child", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy/SKILL.md"));
    const mirrored = writeSkill(join(w.cwd, "worker/deploy/SKILL.md"));
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const grandchild = hosts.create(w.cwd, { store: new MemoryStore() });
    const id = host.start();
    host.options.skills = [deploy];
    host.prompt();
    host.input("/skill:deploy");
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();

    host.manager = sessionManager(w.cwd, { id, parentSession: `${id}-offline` });
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
    grandchild.start({ parentSession: id });
    grandchild.options.skills = [mirrored];
    expect(grandchild.prompt().options.skills).toStrictEqual([]);
    await expect(grandchild.read(mirrored.filePath)).resolves.toStrictEqual(deployBlocked);
  });

  test("does not treat its own session ID as an ancestor", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    const deploy = writeSkill(join(w.cwd, "deploy/SKILL.md"));
    const id = host.manager.getSessionId();
    host.start({ id, parentSession: id });
    host.options.skills = [deploy];
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
    expect(store.reads).toBe(2);
  });

  test("keeps a manual skill grant from granting an instruction with the same label", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const instruction = writeInstruction(join(w.cwd, "shared"));
    const shared = writeSkill(join(w.cwd, "shared-skill/SKILL.md"), { name: "shared" });
    const parent = hosts.create(w.cwd, {
      store: new MemoryStore(overrides([[instruction.path, "disabled"]])),
    });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    child.start({ parentSession: parent.start() });
    parent.options.contextFiles = [instruction];
    parent.options.skills = [shared];
    expect(parent.prompt().options.contextFiles).toStrictEqual([]);
    parent.input("/skill:shared");
    child.options.contextFiles = [instruction];
    child.options.skills = [shared];
    expect(child.prompt().options).toMatchObject({ contextFiles: [], skills: [shared] });
  });

  test("identifies an instruction by its full path to a registered parent policy", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    const instruction = writeInstruction(join(w.cwd, "AGENTS.md"));
    const parent = `${host.manager.getSessionId()}-external`;
    const decide = vi.fn<SessionPolicy["desiredVisible"]>().mockReturnValue(false);
    const policy = { version: 1, match: () => undefined, desiredVisible: decide } as const;
    expect(registerSession(parent, policy)).toBe(true);
    try {
      host.start({ parentSession: parent });
      host.options.contextFiles = [instruction];
      expect(host.prompt().options.contextFiles).toStrictEqual([]);
      expect(decide).toHaveBeenCalledExactlyOnceWith({
        id: instruction.path,
        kind: "instruction",
        name: instruction.path,
      });
    } finally {
      expect(unregisterSession(parent, policy)).toBe(true);
    }
  });

  test("does not inherit an instruction's enabled state by skill name alone", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const parent = hosts.create(w.cwd, { store: new MemoryStore() });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    const shared = writeInstruction(join(w.cwd, "shared"));
    const childSkill = writeSkill(join(w.cwd, "child/shared/SKILL.md"));
    child.start({ parentSession: parent.start() });
    parent.options.contextFiles = [shared];
    child.options.skills = [childSkill];
    expect(parent.prompt().options.contextFiles).toStrictEqual([shared]);
    expect(child.prompt().options.skills).toStrictEqual([]);
  });

  test("does not inherit skill state for an unrelated instruction, even with a path-shaped skill name", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const parent = hosts.create(w.cwd, { store: new MemoryStore() });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    const childInstruction = writeInstruction(join(w.cwd, "AGENTS.md"));
    const odd = writeSkill(join(w.cwd, ".pi/skills/odd/SKILL.md"), { name: childInstruction.path });
    const { skills } = loadSkills({
      cwd: w.cwd,
      agentDir: w.agentDir,
      skillPaths: [odd.filePath],
      includeDefaults: false,
    });
    expect(skills.map(({ name }) => name)).toStrictEqual([childInstruction.path]);
    child.start({ parentSession: parent.start() });
    parent.options.skills = skills;
    child.options.contextFiles = [childInstruction];
    expect(parent.prompt().options.skills).toStrictEqual([]);
    expect(child.prompt().options.contextFiles).toStrictEqual([childInstruction]);
  });

  test("a skill command sent to a child does not become a manual grant after detach", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy/SKILL.md"));
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    const id = host.start({ parentSession: `${host.manager.getSessionId()}-offline` });
    host.options.skills = [deploy];
    host.prompt();
    host.input("/skill:deploy");
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
    host.manager = sessionManager(w.cwd, { id });
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(deployBlocked);
  });

  test("uses live parent choices for exact instruction IDs instead of conflicting child choices", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const childCwd = join(w.cwd, "web");
    const shared = writeInstruction(join(w.cwd, "AGENTS.md"));
    const childOnly = writeInstruction(join(childCwd, "AGENTS.md"));
    const parentStore = new MemoryStore(overrides([[shared.path, "disabled"]]));
    const childStore = new MemoryStore(overrides([[shared.path, "enabled"]]));
    const parent = hosts.create(w.cwd, { store: parentStore });
    const child = hosts.create(childCwd, { store: childStore });
    child.start({ parentSession: parent.start() });
    parent.options.contextFiles = [shared];
    child.options.contextFiles = [shared, childOnly];
    expect(parent.prompt().options.contextFiles).toStrictEqual([]);
    expect(child.prompt()).toMatchObject({
      options: { contextFiles: [childOnly] },
      result: undefined,
    });
    await expectReads(child, [shared.path, childOnly.path], [refusal(shared.path), undefined]);

    parentStore.state = overrides([[shared.path, "enabled"]]);
    childStore.state = overrides([
      [shared.path, "disabled"],
      [childOnly.path, "disabled"],
    ]);
    expect(child.prompt()).toMatchObject({
      options: { contextFiles: [shared] },
      result: undefined,
    });
    await expectReads(child, [shared.path, childOnly.path], [undefined, refusal(childOnly.path)]);
  });

  test("applies live parent changes to reads without rewriting a child's frozen catalog", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const research = writeSkill(join(w.agentDir, "skills", "research", "SKILL.md"), {
      sourceInfo: { scope: "user" },
    });
    const store = new MemoryStore();
    const parent = hosts.create(w.cwd, { store });
    const child = hosts.create(w.cwd, { store: new MemoryStore() });
    child.start({ parentSession: parent.start() });
    parent.options.skills = [research];
    child.options.skills = [research];
    expect(parent.prompt().options.skills).toStrictEqual([research]);
    child.record(systemMessage({ skills: `<location>${research.filePath}</location>` }));
    child.record(assistantMessage());
    expect(child.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
    await expect(child.read(research.filePath)).resolves.toBeUndefined();

    store.state = overrides([[research.filePath, "disabled"]]);

    await expect(child.read(research.filePath)).resolves.toStrictEqual(refusal('skill "research"'));
    expect(child.prompt()).toMatchObject({
      options: { skills: [research] },
      result: {
        message: {
          customType: "skills",
          display: false,
          details: { version: 1, visible: [] },
          content: `${adviceHeader}\nDisabled skills (do not load unless the user invokes /skill:<name>): research`,
        },
      },
    });
    store.loadError = loadFailure;
    await expect(child.read(research.filePath)).resolves.toStrictEqual(refusal('skill "research"'));
    expect(child.notices).toStrictEqual([]);
    expect(child.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
  });

  test("follows live ancestors, falls back after detach or failure, and never follows an old ID", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const rootCwd = join(w.cwd, "root");
    const parentCwd = join(w.cwd, "parent");
    const leafCwd = join(w.cwd, "leaf");
    const rootSkill = writeSkill(join(rootCwd, "mirror", "SKILL.md"));
    const parentSkill = writeSkill(join(parentCwd, "deploy", "SKILL.md"));
    const rootDeploy = writeSkill(join(rootCwd, "deploy", "SKILL.md"));
    const leafSkill = writeSkill(join(leafCwd, "deploy", "SKILL.md"));
    const local = writeSkill(join(leafCwd, "local", "SKILL.md"));
    const rootEnabled = overrides([
      [rootDeploy.filePath, "enabled"],
      [rootSkill.filePath, "enabled"],
    ]);
    const rootStore = new MemoryStore(rootEnabled);
    const parentStore = new MemoryStore();
    const leafStore = new MemoryStore(
      overrides([
        [local.filePath, "enabled"],
        [leafSkill.filePath, "enabled"],
      ]),
    );
    const root = hosts.create(rootCwd, { store: rootStore });
    const parent = hosts.create(parentCwd, { store: parentStore });
    const leaf = hosts.create(leafCwd, { store: leafStore });
    const ancestor = `${basename(w.root)}-ancestor`;
    const newAncestor = `${basename(w.root)}-new-ancestor`;
    const parentId = parent.start({ parentSession: root.start({ id: ancestor }) });
    leaf.start({ parentSession: parentId });
    root.options.skills = [rootSkill, rootDeploy];
    parent.options.skills = [parentSkill];
    leaf.options.skills = [leafSkill, local];
    root.prompt();
    parent.prompt();
    const check = async (
      listed: ReadonlyArray<typeof local>,
      deploy: typeof deployBlocked | undefined,
    ) => {
      expect(leaf.prompt().options.skills).toStrictEqual(listed);
      await expectReads(leaf, [leafSkill.filePath, local.filePath], [deploy, undefined]);
    };

    await check([leafSkill, local], undefined);
    rootStore.state = overrides();
    await check([local], deployBlocked);
    rootStore.state = rootEnabled;
    await check([leafSkill, local], undefined);
    root.shutdown();
    await check([local], deployBlocked);

    const returned = hosts.create(rootCwd, { store: rootStore });
    returned.start({ id: ancestor });
    returned.options.skills = root.options.skills;
    returned.prompt();
    await check([leafSkill, local], undefined);
    await expect(leaf.read(rootSkill.filePath)).resolves.toBeUndefined();
    rootStore.loadError = loadFailure;
    await check([local], deployBlocked);
    await expect(leaf.read(rootSkill.filePath)).resolves.toStrictEqual(refusal('skill "mirror"'));
    expect(leaf.notices).toStrictEqual([]);
    parentStore.loadError = loadFailure;
    await check([leafSkill, local], undefined);
    rootStore.loadError = undefined;
    parentStore.loadError = undefined;
    returned.start({ id: newAncestor, reason: "new" });
    await check([local], deployBlocked);
    parent.start({ id: parentId, parentSession: newAncestor, reason: "reload" });
    await check([leafSkill, local], undefined);
    rootStore.state = overrides();
    await check([local], deployBlocked);
    parent.shutdown();
    await check([leafSkill, local], undefined);
    leafStore.state = overrides();
    expect(leaf.prompt().options.skills).toStrictEqual([]);
    await expectReads(
      leaf,
      [leafSkill.filePath, local.filePath],
      [deployBlocked, refusal('skill "local"')],
    );
  });

  test("terminates a two-node parent cycle, failing closed on reads without losing healthy prompt choices", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const research = writeSkill(join(w.agentDir, "skills", "research", "SKILL.md"), {
      sourceInfo: { scope: "user" },
    });
    const aStore = new MemoryStore();
    const bStore = new MemoryStore();
    const a = hosts.create(w.cwd, { store: aStore });
    const b = hosts.create(w.cwd, { store: bStore });
    const aId = `${basename(w.root)}-a`;
    const bId = `${basename(w.root)}-b`;
    a.start({ id: aId, parentSession: bId });
    b.start({ id: bId, parentSession: aId });
    a.options.skills = [research];
    b.options.skills = [research];
    expect(a.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
    expect(b.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
    const reads = aStore.reads + bStore.reads;
    await expect(a.read(research.filePath)).resolves.toStrictEqual(refusal(research.filePath));
    await expect(b.read(research.filePath)).resolves.toStrictEqual(refusal(research.filePath));
    expect(aStore.reads + bStore.reads - reads).toBe(6);
    expect(a.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
  });
});
