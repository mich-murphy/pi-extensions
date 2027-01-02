import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { hideResources } from "../prompt-filter.ts";
import { workspace } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import {
  assistantMessage,
  customMessage,
  promptOptions,
  skill,
  systemMessage,
  userMessage,
} from "./support/inputs.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const cwd = "/work";
const alphaPath = "/s/a & <b>/SKILL.md";
const betaPath = "/s/b/SKILL.md";
const rulesPath = "/work/AGENTS.md";
const alphaSkill = skill(alphaPath, { name: "alpha", description: `Alpha's "skill"` });
const betaSkill = skill(betaPath, { name: "beta", description: "Beta" });
const rulesFile = { path: rulesPath, content: "Be careful" };
const oddSkill = skill("/s/odd/SKILL.md", { description: `line\n<>&"'` });
const oddFile = { path: "/work/sub/AGENTS.md", content: `\n<>&"'` };
const lastFile = { path: "/work/end/AGENTS.md", content: "" };
const allFiles = [rulesFile, oddFile, lastFile];
const allSkills = [alphaSkill, oddSkill, betaSkill];
const all = { contextFiles: allFiles, skills: allSkills };
Object.freeze(allFiles);
Object.freeze(allSkills);
for (const item of [...allFiles, ...allSkills]) {
  Object.freeze(item);
}
const empty = { contextFiles: [], skills: [] };

describe("Structured prompt input", () => {
  test.each([
    { name: "missing arrays", fields: {}, hidden: [], expected: empty },
    { name: "empty arrays", fields: empty, hidden: [alphaPath, rulesPath], expected: empty },
    { name: "nothing hidden", fields: all, hidden: [], expected: all },
    {
      name: "everything hidden",
      fields: all,
      hidden: [rulesPath, oddFile.path, lastFile.path, alphaPath, oddSkill.filePath, betaPath],
      expected: empty,
    },
    {
      name: "middle entries hidden",
      fields: all,
      hidden: [oddFile.path, oddSkill.filePath],
      expected: { contextFiles: [rulesFile, lastFile], skills: [alphaSkill, betaSkill] },
    },
    {
      name: "mixed visibility with literal markup",
      fields: all,
      hidden: [rulesPath, betaPath],
      expected: { contextFiles: [oddFile, lastFile], skills: [alphaSkill, oddSkill] },
    },
  ])(
    "filters private options without changing surviving objects: $name",
    ({ fields, hidden, expected }) => {
      const input = promptOptions(cwd, { ...fields, customPrompt: "User's system text" });
      const hiddenPaths = new Set<string>(hidden);
      hideResources(input, (path) => hiddenPaths.has(path));
      expect(input).toStrictEqual({ cwd, customPrompt: "User's system text", ...expected });
      for (const [i, file] of expected.contextFiles.entries()) {
        expect(input.contextFiles?.[i]).toBe(file);
      }
      for (const [i, item] of expected.skills.entries()) {
        expect(input.skills?.[i]).toBe(item);
      }
      expect(all.contextFiles).toHaveLength(3);
      expect(all.skills).toHaveLength(3);
    },
  );
});

describe("Native prompt policy and obsolete notes", () => {
  test("applies one normalized choice to repeated paths without deduplicating Pi's surviving options", () => {
    using w = workspace();
    using hosts = fakeHosts();
    const instruction = join(w.cwd, "AGENTS.md");
    const item = join(w.cwd, "a & <b>/SKILL.md");
    const store = new MemoryStore(
      overrides([
        [instruction, "disabled"],
        [item, "disabled"],
      ]),
    );
    const host = hosts.create(w.cwd, { store });
    host.start();
    const contextFiles = [
      { path: "drafts/../AGENTS.md", content: "First instruction" },
      { path: instruction, content: "Later instruction" },
    ];
    const skills = [
      skill(`${w.cwd}/drafts/../a & <b>//SKILL.md`, { name: "first", description: "First skill" }),
      skill(item, { name: "later", description: "Later skill" }),
    ];
    host.options = { cwd: w.cwd, contextFiles, skills };
    expect(host.prompt().options).toMatchObject({ contextFiles: [], skills: [] });
    store.state = overrides([[item, "enabled"]]);
    const prompt = host.prompt();
    expect(prompt.options.contextFiles).toStrictEqual(contextFiles);
    expect(prompt.options.skills).toStrictEqual(skills);
    expect(prompt.result).toBeUndefined();
  });

  test.each([
    { type: "skills", details: { version: 1, visible: [] } },
    { type: "pi-skill-toggle", details: { visible: [betaPath] } },
    { type: "skills", details: undefined },
    { type: "skills", details: 1 },
    { type: "skills", details: { version: 1 } },
    { type: "skills", details: { visible: [betaPath, 3] } },
  ])("filters $type regardless of saved details: $details", ({ type, details }) => {
    using hosts = fakeHosts();
    const host = hosts.create(cwd);
    host.manager.appendCustomMessageEntry(type, "Old advice", false, details);
    host.start({ manager: host.manager });
    const head = systemMessage({ skills: "Initial skills" });
    const initial = userMessage("Initial question");
    const assistant = { ...assistantMessage(), customType: "skills" };
    const patch = systemMessage({ project_context: "Changed instructions" });
    const keep = customMessage("pi-skills", details, "Unrelated custom message");
    const current = userMessage("Follow-up");
    const expected = [head, initial, assistant, patch, keep, current];
    const messages = [head, initial, customMessage(type, details), assistant, patch, keep, current];
    const filter = host.handlers.context_with_system;
    expect(filter?.({ type: "context_with_system", messages })).toStrictEqual({
      messages: expected,
    });
    expect(messages).toHaveLength(expected.length + 1);
    expect(filter?.({ type: "context_with_system", messages: expected })).toBeUndefined();
  });

  test("registers legacy filtering only for sessions with old notes and detaches it on change and shutdown", () => {
    using hosts = fakeHosts();
    const host = hosts.create(cwd);
    host.start();
    expect(host.handlers.context_with_system).toBeUndefined();
    host.manager.appendMessage(customMessage("skills", undefined));
    const legacy = host.manager;
    host.start({ manager: legacy });
    expect(host.handlers.context_with_system).toBeTypeOf("function");
    host.start({ reason: "new" });
    expect(host.handlers.context_with_system).toBeUndefined();
    host.start({ manager: legacy });
    expect(host.handlers.context_with_system).toBeTypeOf("function");
    host.shutdown();
    expect(host.handlers.context_with_system).toBeUndefined();
  });
});
