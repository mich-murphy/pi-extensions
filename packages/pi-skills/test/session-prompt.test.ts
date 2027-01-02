import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions, Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { buildSystemPromptSections } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import type { ToggleValue } from "../resources.ts";
import {
  expectReads,
  loadFailure,
  loadNotice,
  refusal,
  unavailable,
} from "./session-expectations.ts";
import {
  mainCheckout,
  workspace,
  writeFile,
  writeInstruction,
  writeSkill,
} from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import { promptOptions } from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const alphaBlocked = refusal('skill "alpha"');
const betaBlocked = refusal('skill "beta"');
const rulesBlocked = refusal("AGENTS.md");
const unavailableCatalog = [
  unavailable("AGENTS.md"),
  unavailable('skill "alpha"'),
  unavailable('skill "beta"'),
  undefined,
];
const openai = { provider: "openai", id: "fixture", name: "Fixture" };
const readers = [
  { label: "no model", selected: ["read"], hidden: [], reader: "read" },
  {
    label: "Claude",
    model: { ...openai, provider: "anthropic" },
    selected: ["read"],
    hidden: [],
    reader: "read",
  },
  {
    label: "OpenAI with default readers",
    model: openai,
    selected: ["read", "bash"],
    hidden: [],
    reader: "read",
  },
  { label: "OpenAI with Bash", model: openai, selected: ["bash"], hidden: [], reader: "bash" },
  {
    label: "OpenAI with only edit",
    model: openai,
    selected: ["edit"],
    hidden: [],
    reader: undefined,
  },
  { label: "OpenAI with read", model: openai, selected: ["read"], hidden: [], reader: "read" },
  {
    label: "OpenAI with Bash hidden behind codemode",
    model: openai,
    selected: ["bash", "codemode"],
    hidden: ["bash"],
    reader: "indirect",
  },
] satisfies ReadonlyArray<{
  label: string;
  model?: BuildSystemPromptOptions["model"];
  selected: Array<string>;
  hidden: Array<string>;
  reader: Parameters<typeof formatSkillsForPrompt>[1] | undefined;
}>;

function modelInput(model: BuildSystemPromptOptions["model"]) {
  return model === undefined ? {} : { model };
}

function expectedCatalog(
  skills: Array<Skill>,
  reader: Parameters<typeof formatSkillsForPrompt>[1] | undefined,
) {
  return reader === undefined || skills.length === 0
    ? undefined
    : `<skills>\n${formatSkillsForPrompt(skills, reader).trim()}\n</skills>`;
}

function expectedInstructions(files: NonNullable<BuildSystemPromptOptions["contextFiles"]>) {
  const blocks = files.map(
    ({ path, content }) =>
      `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
  );
  return files.length === 0
    ? undefined
    : `<project_context>\nProject-specific instructions and guidelines:\n\n${blocks.join("\n\n")}\n</project_context>`;
}

const guardSessions = [
  { label: "main", identity: {} },
  { label: "child with an offline parent", identity: { parentSession: "offline-parent" } },
];

function repositoryChoices(
  repository: string,
  entries: ReadonlyArray<readonly [string, ToggleValue]>,
) {
  return overrides([], new Map([[repository, new Map(entries)]]));
}

describe("Session prompt visibility and state recovery", () => {
  test("rejects a saved key with a NUL in a component removed by normalization", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const research = writeSkill(join(w.agentDir, "skills", "research", "SKILL.md"), {
      sourceInfo: { scope: "user" },
    });
    const state = join(w.agentDir, "pi-skills.json");
    const host = hosts.create(w.cwd);
    host.start();
    host.options.skills = [research];
    const save = (part: string) =>
      writeFile(
        state,
        JSON.stringify({
          version: 7,
          files: { [`${w.agentDir}/skills/${part}/../research/SKILL.md`]: "disabled" },
          repositories: {},
        }),
      );

    save("bad\0");
    expect(host.prompt().options.skills).toStrictEqual([]);
    expect(host.notices).toStrictEqual([
      [expect.stringContaining("has an invalid entry"), "error"],
    ]);

    save("valid");
    expect(host.prompt().options.skills).toStrictEqual([]);
  });

  test("filters a trusted contribution by saved choice without treating manual-only or foreign temporary skills as enabled choices", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const design = writeSkill(join(w.cwd, ".claude", "skills", "design", "SKILL.md"), {
      sourceInfo: { scope: "temporary" },
    });
    const foreign = writeSkill(join(w.root, "other", "foreign", "SKILL.md"), {
      sourceInfo: { scope: "temporary" },
    });
    const research = writeSkill(join(w.agentDir, "skills", "research", "SKILL.md"), {
      sourceInfo: { scope: "user" },
      disableModelInvocation: true,
    });
    const store = new MemoryStore(
      overrides([
        [research.filePath, "enabled"],
        [foreign.filePath, "disabled"],
      ]),
    );
    const host = hosts.create(w.cwd, { store });
    await expect(host.boot()).resolves.toStrictEqual({ skillPaths: [design.filePath] });
    host.options.skills = [design, research, foreign];
    expect(host.prompt()).toMatchObject({ options: { skills: [foreign] }, result: undefined });

    store.state = overrides([
      [design.filePath, "enabled"],
      [research.filePath, "enabled"],
      [foreign.filePath, "disabled"],
    ]);
    const enabled = host.prompt();
    expect(enabled.options.skills).toStrictEqual([design, foreign]);
    expect(enabled.result).toBeUndefined();

    host.trusted = false;
    await expect(host.discover("reload")).resolves.toBeUndefined();
    store.state = overrides([
      [design.filePath, "disabled"],
      [research.filePath, "enabled"],
      [foreign.filePath, "disabled"],
    ]);
    expect(host.prompt()).toMatchObject({
      options: { skills: [design, foreign] },
      result: undefined,
    });
    expect(store.writes).toStrictEqual([]);
  });

  test("reads saved choices from the agent directory rather than the project", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const research = writeSkill(join(w.agentDir, "skills", "research", "SKILL.md"), {
      sourceInfo: { scope: "user" },
    });
    const bytes = `${JSON.stringify({
      version: 7,
      files: { [research.filePath]: "disabled" },
      repositories: {},
    })}\n`;
    const settings = writeFile(join(w.agentDir, "pi-skills.json"), bytes);
    const decoy = writeFile(join(w.cwd, "pi-skills.json"), bytes);
    const saved = hosts.create(w.cwd);
    saved.start();
    saved.options.skills = [research];
    expect(saved.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    expect(readFileSync(settings, "utf8")).toBe(bytes);

    rmSync(settings);
    const defaults = hosts.create(w.cwd);
    defaults.start();
    defaults.options.skills = [research];
    expect(defaults.prompt()).toMatchObject({ options: { skills: [research] }, result: undefined });
    expect(readFileSync(decoy, "utf8")).toBe(bytes);
  });

  test.each(guardSessions)(
    "fails closed for loaded resources in a $label session and retries state on the next read",
    async ({ identity }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const repository = mainCheckout(w.cwd);
      const rules = writeInstruction(join(w.cwd, "AGENTS.md"));
      const nested = writeInstruction(join(w.cwd, "web", "AGENTS.md"));
      const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
      const readme = writeFile(join(w.cwd, "README.md"), "Public.\n");
      const store = new MemoryStore(
        repositoryChoices(repository, [
          ["AGENTS.md", "disabled"],
          ["web/AGENTS.md", "disabled"],
        ]),
      );
      const host = hosts.create(w.cwd, { store });
      host.start(identity);
      host.options = promptOptions(w.cwd, { contextFiles: [rules], skills: [deploy] });
      expect(host.prompt()).toMatchObject({
        options: { contextFiles: [], skills: [] },
        result: undefined,
      });
      await expect(host.read(nested.path)).resolves.toStrictEqual(refusal("web/AGENTS.md"));
      store.loadError = loadFailure;
      const paths = [rules.path, deploy.filePath, nested.path, readme];
      const readsBefore = store.reads;
      await expectReads(host, paths, [
        unavailable("AGENTS.md"),
        unavailable('skill "deploy"'),
        undefined,
        undefined,
      ]);
      expect(store.reads - readsBefore).toBe(4);
      expect(host.notices).toStrictEqual([loadNotice]);

      store.state = repositoryChoices(repository, [
        ["deploy/SKILL.md", "enabled"],
        ["web/AGENTS.md", "disabled"],
      ]);
      store.loadError = undefined;
      await expectReads(host, paths, [undefined, undefined, refusal("web/AGENTS.md"), undefined]);
      expect(host.notices).toStrictEqual([loadNotice]);
      expect(store.writes).toStrictEqual([]);
    },
  );

  test("keeps an explicitly invoked skill readable even if settings become unavailable", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    const reference = writeFile(join(deploy.baseDir, "references", "steps.md"), "Deploy steps.\n");
    const alpha = writeSkill(join(w.cwd, "alpha", "SKILL.md"));
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    host.start();
    host.options.skills = [deploy, alpha];
    expect(host.prompt().options.skills).toStrictEqual([]);
    store.loadError = loadFailure;
    await expect(host.read(reference)).resolves.toStrictEqual(unavailable('skill "deploy"'));
    host.input("/skill:deploy ship it");
    await expectReads(
      host,
      [deploy.filePath, reference, alpha.filePath],
      [undefined, undefined, unavailable('skill "alpha"')],
    );
    expect(host.notices).toStrictEqual([loadNotice]);
    expect(store.writes).toStrictEqual([]);
  });

  test("preserves an existing manual grant across a prompt settings failure and recovery", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const deploy = writeSkill(join(w.cwd, "deploy", "SKILL.md"));
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    host.start();
    host.options.skills = [deploy];
    expect(host.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    await expect(host.read(deploy.filePath)).resolves.toStrictEqual(refusal('skill "deploy"'));
    host.input("/skill:deploy ship it");
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();

    store.loadError = loadFailure;
    expect(host.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    expect(host.notices).toStrictEqual([loadNotice]);
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();

    store.loadError = undefined;
    expect(host.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();
    expect(host.notices).toStrictEqual([loadNotice]);
    expect(store.writes).toStrictEqual([]);
  });

  test("omits managed resources on first-turn and later faults, then reapplies saved choices", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const repository = mainCheckout(w.cwd);
    const rules = writeInstruction(join(w.cwd, "AGENTS.md"), "Follow the project rules.");
    const alpha = writeSkill(join(w.cwd, "alpha", "SKILL.md"));
    const beta = writeSkill(join(w.cwd, "beta", "SKILL.md"));
    const readme = writeFile(join(w.cwd, "README.md"), "Public.\n");
    const paths = [rules.path, alpha.filePath, beta.filePath, readme];
    const store = new MemoryStore(repositoryChoices(repository, [["alpha/SKILL.md", "enabled"]]));
    const host = hosts.create(w.cwd, { store });
    host.start();
    host.options = promptOptions(w.cwd, { contextFiles: [rules], skills: [beta, alpha] });
    store.loadError = loadFailure;
    const hidden = { options: { contextFiles: [], skills: [], sections: {} }, result: undefined };
    expect(host.prompt()).toMatchObject(hidden);
    expect(host.prompt()).toMatchObject(hidden);
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice]);

    store.loadError = undefined;
    const initial = { options: { contextFiles: [rules], skills: [alpha] }, result: undefined };
    expect(host.prompt()).toMatchObject(initial);
    await expectReads(host, paths, [undefined, undefined, betaBlocked, undefined]);

    store.state = repositoryChoices(repository, [
      ["AGENTS.md", "disabled"],
      ["beta/SKILL.md", "enabled"],
    ]);
    store.loadError = loadFailure;
    expect(host.prompt()).toMatchObject(hidden);
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice, loadNotice]);

    store.loadError = undefined;
    expect(host.prompt()).toMatchObject({
      options: { contextFiles: [], skills: [beta] },
      result: undefined,
    });
    await expectReads(host, paths, [rulesBlocked, alphaBlocked, undefined, undefined]);

    store.state = repositoryChoices(repository, [["beta/SKILL.md", "enabled"]]);
    store.loadError = loadFailure;
    expect(host.prompt()).toMatchObject(hidden);
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice, loadNotice, loadNotice]);
    store.loadError = undefined;
    expect(host.prompt()).toMatchObject({
      options: { contextFiles: [rules], skills: [beta] },
      result: undefined,
    });
    await expectReads(host, paths, [undefined, alphaBlocked, undefined, undefined]);

    store.state = repositoryChoices(repository, [["alpha/SKILL.md", "enabled"]]);
    expect(host.prompt()).toMatchObject(initial);
    await expectReads(host, paths, [undefined, undefined, betaBlocked, undefined]);
    expect(store.writes).toStrictEqual([]);
  });

  test.each(readers)(
    "applies live choices and read protection with $label",
    async ({ model, selected, hidden, reader }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const repository = mainCheckout(w.cwd);
      const rules = writeInstruction(join(w.cwd, "AGENTS.md"), "Follow the project rules.");
      const alpha = writeSkill(join(w.cwd, "alpha", "SKILL.md"));
      const beta = writeSkill(join(w.cwd, "beta", "SKILL.md"));
      const readme = writeFile(join(w.cwd, "README.md"), "Public.\n");
      const paths = [rules.path, alpha.filePath, beta.filePath, readme];
      const store = new MemoryStore(repositoryChoices(repository, [["AGENTS.md", "disabled"]]));
      const host = hosts.create(w.cwd, { store });
      host.start();
      host.options = promptOptions(w.cwd, {
        ...modelInput(model),
        contextFiles: [rules],
        skills: [alpha, beta],
        selectedTools: selected,
        hiddenTools: hidden,
      });
      const expectSections = (skills: Array<typeof alpha>, contextFiles: Array<typeof rules>) => {
        const { options, result } = host.prompt();
        expect(result).toBeUndefined();
        expect(options).toMatchObject({ skills, contextFiles, sections: {} });
        const rendered = buildSystemPromptSections(options);
        expect(rendered.skills).toBe(expectedCatalog(skills, reader));
        expect(rendered.project_context).toBe(expectedInstructions(contextFiles));
      };
      expectSections([], []);
      store.state = repositoryChoices(repository, [
        ["alpha/SKILL.md", "enabled"],
        ["beta/SKILL.md", "enabled"],
      ]);
      store.loadError = loadFailure;
      expectSections([], []);
      await expectReads(host, paths, unavailableCatalog);
      store.loadError = undefined;
      expectSections([alpha, beta], [rules]);
      await expectReads(host, paths, [undefined, undefined, undefined, undefined]);

      store.state = repositoryChoices(repository, [
        ["AGENTS.md", "disabled"],
        ["beta/SKILL.md", "enabled"],
      ]);
      store.loadError = loadFailure;
      expectSections([], []);
      await expectReads(host, paths, unavailableCatalog);
      store.loadError = undefined;
      expectSections([beta], []);
      await expectReads(host, paths, [rulesBlocked, alphaBlocked, undefined, undefined]);
    },
  );
});
