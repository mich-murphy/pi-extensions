import { describe, expect, test } from "vitest";
import { promptSnapshot } from "../prompt-epoch.ts";
import { hideResources } from "../prompt-filter.ts";
import { isInPrompt, promptResources } from "../prompt-view.ts";
import { noteView, toggleNote } from "../toggle-note.ts";
import {
  alpha,
  alphaPath,
  alphaSkill,
  answer,
  answered,
  beta,
  betaPath,
  betaSkill,
  cwd,
  entry,
  fullHead,
  head,
  header,
  ids,
  nativeAlpha,
  nativeBeta,
  nativeRules,
  note,
  options,
  resources,
  row,
  rules,
  rulesFile,
  rulesPath,
  select,
} from "./prompt-fixtures.ts";
import {
  customMessage,
  promptOptions,
  skill,
  systemMessage,
  userMessage,
} from "./support/inputs.ts";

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

const checkpoint = entry({ type: "compaction" });
const malformedSelection = entry({ type: "model_change", provider: "q", modelId: 1 });
const missingIdentity = entry({ type: "message", message: { role: "assistant" } });
const user = entry({ type: "message", message: userMessage("Next") });
const invalidNotes = [
  { label: "the package name", ...customMessage("pi-skills", { visible: [] }) },
  { label: "a non-custom role", ...customMessage("skills", { visible: [] }), role: "assistant" },
  { label: "missing details", role: "custom", customType: "skills" },
  { label: "numeric details", ...customMessage("skills", 1) },
  { label: "missing visible array", ...customMessage("skills", { version: 1 }) },
  { label: "a non-string visible element", ...customMessage("skills", { visible: [betaPath, 3] }) },
];

const branchView = (...messages: ReadonlyArray<{ role: string }>) => [
  ...promptSnapshot({ messages: [fullHead, ...messages], entries: [] }, [alpha, beta, rules]).view,
];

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

  test.each([
    [
      "escaped skill location",
      { skills: "<location>&amp;&lt;&gt;&quot;&apos;</location>" },
      row("skill", `&<>"'`, "special", ""),
      true,
    ],
    [
      "raw skill location",
      { skills: `<location>&<>"'</location>` },
      row("skill", `&<>"'`, "special", ""),
      false,
    ],
    ["alpha in an alpha-only list", { skills: nativeAlpha }, alpha, true],
    ["beta outside an alpha-only list", { skills: nativeAlpha }, beta, false],
    ["path in a description", { skills: `<description>${betaPath}</description>` }, beta, false],
    ["near-match skill path", { skills: `<location>${betaPath}.old</location>` }, beta, false],
    ["skill location in the wrong section", { project_context: nativeAlpha }, alpha, false],
    ["raw instruction path", { project_context: nativeRules }, rules, true],
    [
      "raw instruction path with an ampersand",
      { project_context: '<project_instructions path="/work/a & b/AGENTS.md">' },
      row("instruction", "/work/a & b/AGENTS.md", "rules", ""),
      true,
    ],
    [
      "near-match instruction path",
      { project_context: '<project_instructions path="/work/AGENTS.md.old">' },
      rules,
      false,
    ],
    ["instruction path in the wrong section", { skills: nativeRules }, rules, false],
    ["missing section", {}, alpha, false],
    ["null section", { project_context: null }, rules, false],
  ] as const)(
    "reads native membership only from the matching section and exact marker: %s",
    (_label, sections, resource, expected) => {
      expect(isInPrompt(sections, resource)).toBe(expected);
    },
  );

  test("pairs editable resources by ID once, with instructions first and the first option winning", () => {
    const later = { ...alphaSkill, description: "later" };
    const manual = { ...betaSkill, disableModelInvocation: true };
    const odd = row("instruction", oddFile.path, oddFile.path, oddFile.content);
    const extra = row("skill", "/other/alpha/SKILL.md", "alpha", "Elsewhere");
    const managed = [
      { id: alpha.id, editability: "editable" },
      { id: rules.id, editability: "editable" },
      { id: beta.id, editability: "manual-only" },
      { id: odd.id, editability: "editable" },
      { id: extra.id, editability: "editable" },
    ] as const;
    const input = {
      ...options,
      contextFiles: [oddFile, { path: rulesPath, content: "c" }, lastFile],
      skills: [alphaSkill, later, manual],
    };
    expect(promptResources(input, managed)).toStrictEqual([odd, { ...rules, body: "c" }, alpha]);
    expect(promptResources(promptOptions(cwd), managed)).toStrictEqual([]);
    expect(promptResources(input, [])).toStrictEqual([]);
    expect(
      promptResources({ ...options, skills: [betaSkill, alphaSkill, later] }, [
        { id: alpha.id, editability: "editable" },
        { id: beta.id, editability: "editable" },
      ]),
    ).toStrictEqual([beta, alpha]);
  });

  test("deduplicates differently spelled instruction and skill paths by normalized ID, keeping the first option", () => {
    const input = promptOptions(cwd, {
      contextFiles: [
        { path: "drafts/../AGENTS.md", content: "First instruction" },
        { path: "/work/AGENTS.md", content: "Later instruction" },
      ],
      skills: [
        skill("/s/unused/../a & <b>//SKILL.md", { name: "first", description: "First skill" }),
        skill("/s/a & <b>/SKILL.md", { name: "later", description: "Later skill" }),
      ],
    });
    expect(
      promptResources(input, [
        { id: alpha.id, editability: "editable" },
        { id: rules.id, editability: "editable" },
      ]),
    ).toStrictEqual([
      {
        id: "/work/AGENTS.md",
        kind: "instruction",
        path: "drafts/../AGENTS.md",
        name: "drafts/../AGENTS.md",
        body: "First instruction",
      },
      {
        id: "/s/a & <b>/SKILL.md",
        kind: "skill",
        path: "/s/unused/../a & <b>//SKILL.md",
        name: "first",
        body: "First skill",
      },
    ]);
  });
});

describe("Projected transcript", () => {
  test.each([
    ["no system message", [], [answered, select("q", "m")], "initial"],
    ["no assistant", [head], [select("q", "m")], "frozen"],
    ["no selection after the last assistant", [head], [select("q", "m"), answered], "frozen"],
    ["same model", [head], [answered, select("p", "m")], "frozen"],
    [
      "away and back before an answer",
      [head],
      [answered, select("q", "m"), select("p", "m")],
      "frozen",
    ],
    [
      "different provider followed by a user message",
      [head],
      [answered, select("q", "m"), user],
      "model-change",
    ],
    [
      "different model at the same provider",
      [head],
      [answered, select("p", "other")],
      "model-change",
    ],
    [
      "prior selection supersedes response identity",
      [head],
      [select("p", "m"), select("p", "other"), answered, select("p", "other")],
      "frozen",
    ],
    [
      "response without identity is still the last answer",
      [head],
      [answered, missingIdentity, select("q", "m")],
      "frozen",
    ],
    [
      "valid prior selection and a different provider after an identityless answer",
      [head],
      [select("p", "m"), missingIdentity, select("q", "m")],
      "model-change",
    ],
    [
      "valid prior selection restored after an identityless answer",
      [head],
      [select("p", "m"), missingIdentity, select("p", "m")],
      "frozen",
    ],
    ["no before identity", [head], [missingIdentity, select("q", "m")], "frozen"],
    ["malformed post-answer selection", [head], [answered, malformedSelection], "frozen"],
    [
      "malformed selections do not mask valid ones",
      [head],
      [select("p", "other"), malformedSelection, answered, select("p", "m"), malformedSelection],
      "model-change",
    ],
    [
      "non-model entry with model fields before the answer",
      [head],
      [entry({ type: "custom", provider: "q", modelId: "m" }), answered, select("q", "m")],
      "model-change",
    ],
    [
      "non-message entry carrying an assistant-shaped payload",
      [head],
      [answered, select("q", "m"), entry({ type: "custom", message: answer })],
      "model-change",
    ],
    ["checkpoint followed by an answer", [head], [checkpoint, answered], "frozen"],
    [
      "checkpoint, answer and genuine switch",
      [head],
      [checkpoint, answered, select("q", "m")],
      "model-change",
    ],
    [
      "checkpoint and restore of a pre-checkpoint selection",
      [head],
      [checkpoint, select("q", "m"), answered, select("q", "m")],
      "frozen",
    ],
    [
      "retained selection before checkpoint",
      [head],
      [select("q", "m"), checkpoint, answered, select("q", "m")],
      "frozen",
    ],
    [
      "checkpoint and a selection without an answer",
      [head],
      [checkpoint, select("q", "m")],
      "frozen",
    ],
  ] as const)(
    "opens a new prompt epoch only on setup or a genuine model switch: %s",
    (_label, messages, entries, epoch) => {
      expect(promptSnapshot({ messages, entries }, resources).epoch).toBe(epoch);
    },
  );

  test("replays native section patches and lets a patch replace advice for only its own kind", () => {
    const betaPatch = systemMessage({ skills: nativeBeta });
    const allowBeta = customMessage("skills", { visible: [betaPath] });
    const check = (
      messages: ReadonlyArray<typeof head | typeof allowBeta>,
      sections: object,
      visible: ReadonlyArray<string>,
    ) => {
      const view = promptSnapshot({ messages, entries: [] }, [alpha, beta, rules]);
      expect(view.sections).toStrictEqual(sections);
      expect([...view.view]).toStrictEqual(visible);
    };
    check([head], { skills: nativeAlpha, project_context: nativeRules }, [alphaPath, rulesPath]);
    check([head, betaPatch], { skills: nativeBeta, project_context: nativeRules }, [
      betaPath,
      rulesPath,
    ]);
    check([head, betaPatch, allowBeta], { skills: nativeBeta, project_context: nativeRules }, [
      betaPath,
    ]);
    check([head, allowBeta, betaPatch], { skills: nativeBeta, project_context: nativeRules }, [
      betaPath,
    ]);
    check(
      [head, allowBeta, systemMessage({ skills: nativeAlpha })],
      { skills: nativeAlpha, project_context: nativeRules },
      [alphaPath],
    );
    check([head, allowBeta, systemMessage({ skills: null })], { project_context: nativeRules }, []);
    check(
      [head, allowBeta, systemMessage({ project_context: nativeRules })],
      { skills: nativeAlpha, project_context: nativeRules },
      [betaPath, rulesPath],
    );
    check([head, allowBeta, systemMessage({ project_context: null })], { skills: nativeAlpha }, [
      betaPath,
    ]);
  });

  test("keeps a later whole-catalog note after replaying earlier native sections", () => {
    const allowBeta = customMessage("skills", { visible: [betaPath] });
    const snapshot = promptSnapshot(
      { messages: [head, allowBeta, userMessage("Continue.")], entries: [] },
      [alpha, beta, rules],
    );
    expect([...snapshot.view]).toStrictEqual([betaPath]);
  });

  test("replays advice at the first position of a compacted conversation", () => {
    const allowBeta = customMessage("skills", { visible: [betaPath] });
    const snapshot = promptSnapshot({ messages: [allowBeta], entries: [] }, [alpha, beta]);
    expect([...snapshot.view]).toStrictEqual([betaPath]);
    expect(snapshot.epoch).toBe("initial");
  });

  test("the newest standalone note wins in branch resource order, including an empty override", () => {
    const allowBeta = customMessage("skills", { visible: [betaPath] });
    const otherBranch = customMessage("skills", { visible: [alphaPath] });
    const newer = customMessage("pi-skill-toggle", { visible: [rulesPath, "/unknown", betaPath] });
    const patch = systemMessage({ fixture: nativeAlpha });
    const pretendPatch = {
      ...patch,
      role: "user",
      sections: { skills: null, project_context: null },
    };
    expect(branchView(otherBranch)).toStrictEqual([alphaPath]);
    expect(branchView(allowBeta, newer, patch, pretendPatch)).toStrictEqual([betaPath, rulesPath]);
    expect(branchView(allowBeta, customMessage("skills", { visible: [] }))).toStrictEqual([]);
  });

  test.each(invalidNotes)("ignores $label and keeps the earlier valid note", (invalid) => {
    expect(noteView(invalid)).toBeUndefined();
    const older = customMessage("skills", { visible: [betaPath] });
    expect(
      promptSnapshot({ messages: [head, older, invalid], entries: [] }, resources).view,
    ).toStrictEqual(ids(betaPath));
  });

  test("writes the current note type and restores current and legacy notes, not the package name", () => {
    const item = row("skill", "/a", "a", "Never copy this description");
    expect(toggleNote({ enabled: [], disabled: [item] }, ids(), "read")).toStrictEqual(
      note(`${header}\nDisabled skills (do not load unless the user invokes /skill:<name>): a`, []),
    );
    expect(noteView(customMessage("skills", { version: 1, visible: ["/a"] }))).toStrictEqual(
      new Set(["/a"]),
    );
    expect(
      noteView(customMessage("pi-skill-toggle", { version: 1, visible: ["/a"] })),
    ).toStrictEqual(new Set(["/a"]));
    expect(noteView(customMessage("pi-skills", { version: 1, visible: ["/a"] }))).toBeUndefined();
  });
});
