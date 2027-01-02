import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { ModelRef } from "../prompt-epoch.ts";
import type { ToggleValue } from "../resources.ts";
import {
  adviceHeader,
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
import type { FakeHost } from "./support/host.ts";
import { assistantMessage, customMessage, promptOptions, systemMessage } from "./support/inputs.ts";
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
const readHint = "Use the read tool to load a skill's file when the task matches its description.";
const indirectHint = "Load a skill's file when the task matches its description.";

function expectNote(
  result: ReturnType<FakeHost["prompt"]>["result"],
  visible: ReadonlyArray<string>,
  content: string,
) {
  expect(result).toMatchObject({
    message: { customType: "skills", display: false, details: { version: 1, visible }, content },
  });
}

function skillAdvice(hint: string, ...items: ReadonlyArray<readonly [name: string, path: string]>) {
  return [
    "Enabled skills:",
    "The following skills provide specialized instructions for specific tasks.",
    hint,
    "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
    "",
    "<available_skills>",
    ...items.flatMap(([name, path]) => [
      "  <skill>",
      `    <name>${name}</name>`,
      `    <description>Fixture for ${name}</description>`,
      `    <location>${path}</location>`,
      "  </skill>",
    ]),
    "</available_skills>",
  ].join("\n");
}

function instructionXml(path: string) {
  return `<project_instructions path="${path}">\nFollow the project rules.\n</project_instructions>`;
}

const guardSessions = [
  { label: "main", identity: {} },
  { label: "child with an offline parent", identity: { parentSession: "offline-parent" } },
];

const capable = {
  provider: "openai",
  id: "fixture",
  compat: { supportsMidConvoSystemMessages: true },
} satisfies ModelRef;

const refreshCases = [
  { label: "no model", model: undefined, selected: ["read"], hidden: [], hint: readHint },
  {
    label: "Claude with the flag",
    model: { ...capable, provider: "anthropic" },
    selected: ["read"],
    hidden: [],
    hint: readHint,
  },
  {
    label: "OpenAI without compat",
    model: { provider: "openai", id: "fixture" },
    selected: ["read"],
    hidden: [],
    hint: readHint,
  },
  {
    label: "OpenAI with compat off",
    model: { ...capable, compat: { supportsMidConvoSystemMessages: false } },
    selected: ["read"],
    hidden: [],
    hint: readHint,
  },
  {
    label: "capable OpenAI with only edit",
    model: capable,
    selected: ["edit"],
    hidden: [],
    hint: indirectHint,
  },
  {
    label: "capable OpenAI with read",
    model: capable,
    selected: ["read"],
    hidden: [],
    hint: undefined,
  },
  {
    label: "capable OpenAI with bash hidden behind codemode",
    model: capable,
    selected: ["bash", "codemode"],
    hidden: ["bash"],
    hint: undefined,
  },
];

function catalogExpectation(
  hint: string | undefined,
  skills: ReadonlyArray<ReturnType<typeof writeSkill>>,
) {
  return hint === undefined ? skills : [];
}

function fullEnableAdvice(
  hint: string | undefined,
  rulesPath: string,
  ...skills: ReadonlyArray<readonly [string, string]>
) {
  return [
    adviceHeader,
    ...(hint === undefined ? [] : [skillAdvice(hint, ...skills)]),
    "Enabled instructions:",
    instructionXml(rulesPath),
  ].join("\n");
}

function catalogOnlyNote(hint: string | undefined, path: string) {
  return hint === undefined
    ? undefined
    : {
        customType: "skills",
        display: false,
        version: 1,
        visible: [path],
        content: `${adviceHeader}\n${skillAdvice(hint, ["beta", path])}`,
      };
}

function adviceWithoutPreviews(result: ReturnType<FakeHost["prompt"]>["result"]) {
  const note = result?.message;
  return (
    note && {
      customType: note.customType,
      display: note.display,
      content: note.content,
      version: note.details.version,
      visible: note.details.visible,
    }
  );
}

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
    expect(host.prompt().options.skills).toStrictEqual([research]);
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
    expect(host.prompt()).toMatchObject({ options: { skills: [deploy] }, result: undefined });
    expect(host.notices).toStrictEqual([loadNotice]);
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();

    store.loadError = undefined;
    expect(host.prompt()).toMatchObject({ options: { skills: [] }, result: undefined });
    await expect(host.read(deploy.filePath)).resolves.toBeUndefined();
    expect(host.notices).toStrictEqual([loadNotice]);
    expect(store.writes).toStrictEqual([]);
  });

  test("recovers first-turn choices and preserves a frozen prompt through repeated faults and later successful loads", async () => {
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
    const initialFailure = {
      options: { contextFiles: [rules], skills: [beta, alpha], sections: {} },
      result: undefined,
    };
    expect(host.prompt()).toMatchObject(initialFailure);
    expect(host.prompt()).toMatchObject(initialFailure);
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice]);

    store.loadError = undefined;
    const frozen = { contextFiles: [rules], skills: [alpha], sections: {} };
    expect(host.prompt()).toMatchObject({ options: frozen, result: undefined });
    await expectReads(host, paths, [undefined, undefined, betaBlocked, undefined]);
    host.record(
      systemMessage({
        skills: `<location>${alpha.filePath}</location>`,
        project_context: instructionXml(rules.path),
      }),
    );
    host.record(assistantMessage());
    const recordedSections = host.manager.buildSessionProjection().messages;

    store.state = repositoryChoices(repository, [
      ["AGENTS.md", "disabled"],
      ["beta/SKILL.md", "enabled"],
    ]);
    store.loadError = loadFailure;
    expect(host.prompt()).toMatchObject({ options: frozen, result: undefined });
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice, loadNotice]);

    store.loadError = undefined;
    const changed = host.prompt();
    expect(changed.options).toMatchObject(frozen);
    const denyAlpha = "Disabled skills (do not load unless the user invokes /skill:<name>): alpha";
    const enableBeta = skillAdvice(readHint, ["beta", beta.filePath]);
    const firstAdvice = `${adviceHeader}\n${denyAlpha}\nDisabled instructions (disregard): ${rules.path}\n${enableBeta}`;
    expectNote(changed.result, [beta.filePath], firstAdvice);
    await expectReads(host, paths, [rulesBlocked, alphaBlocked, undefined, undefined]);
    expect(host.manager.buildSessionProjection().messages).toStrictEqual(recordedSections);
    host.record(customMessage("skills", { version: 1, visible: [beta.filePath] }, firstAdvice));

    store.state = repositoryChoices(repository, [["beta/SKILL.md", "enabled"]]);
    store.loadError = loadFailure;
    expect(host.prompt()).toMatchObject({ options: frozen, result: undefined });
    await expectReads(host, paths, unavailableCatalog);
    expect(host.notices).toStrictEqual([loadNotice, loadNotice, loadNotice]);
    store.loadError = undefined;
    const rulesRestored = host.prompt();
    expect(rulesRestored.options).toMatchObject(frozen);
    expectNote(
      rulesRestored.result,
      [rules.path, beta.filePath],
      `${adviceHeader}\n${denyAlpha}\n${enableBeta}`,
    );
    await expectReads(host, paths, [undefined, alphaBlocked, undefined, undefined]);
    host.record(
      customMessage(
        "skills",
        { version: 1, visible: [rules.path, beta.filePath] },
        `${adviceHeader}\n${denyAlpha}\n${enableBeta}`,
      ),
    );

    store.state = repositoryChoices(repository, [["alpha/SKILL.md", "enabled"]]);
    const reverted = host.prompt();
    expect(reverted.options).toMatchObject(frozen);
    expectNote(
      reverted.result,
      [rules.path, alpha.filePath],
      "This note supersedes earlier /skills notes.\nThe system prompt's skills and project instructions apply as listed.",
    );
    await expectReads(host, paths, [undefined, undefined, betaBlocked, undefined]);
    expect(store.writes).toStrictEqual([]);
  });

  test("reissues a matching note when the latest replayed content is text blocks", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    host.start();
    host.options.skills = [writeSkill(join(w.cwd, "deploy", "SKILL.md"))];
    host.record(systemMessage({ skills: null }));
    const text =
      "This note supersedes earlier /skills notes.\nThe system prompt's skills and project instructions apply as listed.";
    const note = customMessage("skills", { version: 1, visible: [] }, text);
    host.record(note);
    expect(host.prompt().result).toBeUndefined();

    host.record({ ...note, content: [{ type: "text", text }] });
    const replayed = host.prompt();
    expect(replayed.options.skills).toStrictEqual([]);
    expectNote(replayed.result, [], text);
  });

  test.each(refreshCases)(
    "refreshes only the eligible part of the frozen catalog for $label",
    async ({ model, selected, hidden, hint }) => {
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
      host.model = model;
      host.options = promptOptions(w.cwd, {
        contextFiles: [rules],
        skills: [alpha, beta],
        selectedTools: selected,
        hiddenTools: hidden,
      });
      const empty = { skills: [], contextFiles: [], sections: {} };
      expect(host.prompt()).toMatchObject({ options: empty, result: undefined });
      host.record(systemMessage({ skills: null, project_context: null }));
      host.record(assistantMessage());

      store.state = repositoryChoices(repository, [
        ["alpha/SKILL.md", "enabled"],
        ["beta/SKILL.md", "enabled"],
      ]);
      store.loadError = loadFailure;
      expect(host.prompt()).toMatchObject({ options: empty, result: undefined });
      await expectReads(host, paths, unavailableCatalog);
      store.loadError = undefined;
      const allEnabled = host.prompt();
      expect(allEnabled.options).toMatchObject({
        ...empty,
        skills: catalogExpectation(hint, [alpha, beta]),
      });
      expectNote(
        allEnabled.result,
        [rules.path, alpha.filePath, beta.filePath],
        fullEnableAdvice(hint, rules.path, ["alpha", alpha.filePath], ["beta", beta.filePath]),
      );
      await expectReads(host, paths, [undefined, undefined, undefined, undefined]);

      const allEnabledCatalog = catalogExpectation(hint, [alpha, beta]);
      host.record(
        systemMessage({
          skills: allEnabledCatalog
            .map(({ filePath }) => `<location>${filePath}</location>`)
            .join("\n"),
        }),
      );
      store.state = repositoryChoices(repository, [
        ["AGENTS.md", "disabled"],
        ["beta/SKILL.md", "enabled"],
      ]);
      store.loadError = loadFailure;
      expect(host.prompt()).toMatchObject({
        options: { ...empty, skills: allEnabledCatalog },
        result: undefined,
      });
      await expectReads(host, paths, unavailableCatalog);
      store.loadError = undefined;
      const betaOnly = host.prompt();
      expect(betaOnly.options).toMatchObject({
        ...empty,
        skills: catalogExpectation(hint, [beta]),
      });
      expect(adviceWithoutPreviews(betaOnly.result)).toStrictEqual(
        catalogOnlyNote(hint, beta.filePath),
      );
      await expectReads(host, paths, [rulesBlocked, alphaBlocked, undefined, undefined]);
    },
  );
});
