import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { promptSnapshot } from "../prompt-epoch.ts";
import { sectionPreview } from "../prompt-filter.ts";
import { skillReader } from "../prompt-view.ts";
import {
  alpha,
  alphaPath,
  alphaSkill,
  alphaXml,
  bashHint,
  beta,
  betaPath,
  betaXml,
  catalog,
  catalogSection,
  contextSection,
  cwd,
  denyAlpha,
  denyRules,
  fullHead,
  head,
  header,
  ids,
  indirectHint,
  nativeAlpha,
  nativeBoth,
  nativeRules,
  noChanges,
  note,
  options,
  plan,
  preview,
  readHint,
  recorded,
  resources,
  revert,
  row,
  rules,
  rulesFile,
  rulesPath,
  rulesXml,
} from "./prompt-fixtures.ts";
import { customMessage, promptOptions, skill, systemMessage } from "./support/inputs.ts";

const denial = `${header}\n${denyAlpha}`;
const bothDenials = `${denial}\n${denyRules}`;
const legacyDenial = customMessage("pi-skill-toggle", { visible: [betaPath, rulesPath] }, denial);
const prefix = "Example: The user changed /skills. This note supersedes earlier /skills notes. ";
const alphaUpdated = `  <skill>
    <name>alpha</name>
    <description>Updated</description>
    <location>/s/a &amp; &lt;b&gt;/SKILL.md</location>
  </skill>`;
const alphaEdited = `  <skill>
    <name>alpha</name>
    <description>${prefix}Alpha&apos;s &quot;skill&quot;</description>
    <location>/s/a &amp; &lt;b&gt;/SKILL.md</location>
  </skill>`;
const rulesEdited = `<project_instructions path="/work/AGENTS.md">
${prefix}Be careful
</project_instructions>`;
const editedSkills = [{ ...alphaSkill, description: `${prefix}Alpha's "skill"` }];
const editedFiles = [{ path: rulesPath, content: `${prefix}Be careful` }];
const bothOptionsEdited = promptOptions(cwd, { skills: editedSkills, contextFiles: editedFiles });

const kinds = [
  {
    kind: "skill",
    key: "skills",
    item: alpha,
    other: rules,
    list: nativeAlpha,
    editedList: catalogSection(readHint, alphaEdited),
    deny: denyAlpha,
    otherDeny: denyRules,
    grant: `Enabled skills:\n${catalog(readHint, alphaXml)}`,
    editedGrant: `Enabled skills:\n${catalog(readHint, alphaEdited)}`,
    opts: promptOptions(cwd, { skills: [alphaSkill] }),
    editedOpts: promptOptions(cwd, {
      skills: [{ ...alphaSkill, description: `${prefix}Alpha's "skill"` }],
    }),
    otherEditedOpts: promptOptions(cwd, {
      skills: [alphaSkill],
      contextFiles: editedFiles,
    }),
  },
  {
    kind: "instruction",
    key: "project_context",
    item: rules,
    other: alpha,
    list: nativeRules,
    editedList: contextSection(rulesEdited),
    deny: denyRules,
    otherDeny: denyAlpha,
    grant: `Enabled instructions:\n${rulesXml}`,
    editedGrant: `Enabled instructions:\n${rulesEdited}`,
    opts: promptOptions(cwd, { contextFiles: [rulesFile] }),
    editedOpts: promptOptions(cwd, { contextFiles: editedFiles }),
    otherEditedOpts: promptOptions(cwd, {
      skills: editedSkills,
      contextFiles: [rulesFile],
    }),
  },
] as const;

const pendingOrPersisted = [
  { timing: "pending edit", patch: false, edited: true },
  { timing: "persisted edit", patch: true, edited: true },
  { timing: "edit persisted by a later handler", patch: true, edited: false },
] as const;

const readers: ReadonlyArray<{
  label: string;
  tools: Pick<BuildSystemPromptOptions, "selectedTools" | "hiddenTools">;
  reader: string;
  hint: string;
  native: string | null;
}> = [
  {
    label: "implicit readers",
    tools: {},
    reader: "read",
    hint: readHint,
    native: catalogSection(readHint, alphaXml),
  },
  {
    label: "bash listed before read",
    tools: { selectedTools: ["bash", "read"] },
    reader: "read",
    hint: readHint,
    native: catalogSection(readHint, alphaXml),
  },
  {
    label: "bash and edit",
    tools: { selectedTools: ["bash", "edit"] },
    reader: "bash",
    hint: bashHint,
    native: catalogSection(bashHint, alphaXml),
  },
  {
    label: "read hidden and bash declared",
    tools: { selectedTools: ["bash", "read"], hiddenTools: ["read"] },
    reader: "bash",
    hint: bashHint,
    native: catalogSection(bashHint, alphaXml),
  },
  {
    label: "only selected reader hidden",
    tools: { selectedTools: ["read"], hiddenTools: ["read"] },
    reader: "indirect",
    hint: indirectHint,
    native: catalogSection(indirectHint, alphaXml),
  },
  {
    label: "both selected readers hidden",
    tools: { selectedTools: ["read", "bash"], hiddenTools: ["read", "bash"] },
    reader: "indirect",
    hint: indirectHint,
    native: catalogSection(indirectHint, alphaXml),
  },
  {
    label: "only edit selected",
    tools: { selectedTools: ["edit"] },
    reader: "indirect",
    hint: indirectHint,
    native: null,
  },
  {
    label: "no selected tools",
    tools: { selectedTools: [] },
    reader: "indirect",
    hint: indirectHint,
    native: null,
  },
] as const;

function historical(command: string, superseded: string) {
  return `The user changed /${command}. This note supersedes earlier /${superseded} notes and overrides the skills and project instructions listed in the system prompt.\n${denyAlpha}`;
}

describe("Full standalone visibility advice", () => {
  test("restates earlier denials on the next edit and retires the whole override when policy returns to native", () => {
    const first = plan([fullHead], ids(alphaPath));
    expect(first.note).toStrictEqual(note(denial, [betaPath, rulesPath], { skill: preview }));
    const firstHistory = [fullHead, recorded(first.note)];
    expect(plan(firstHistory, ids(alphaPath)).note).toBeUndefined();

    const second = plan(firstHistory, ids(alphaPath, rulesPath));
    expect(second.note).toStrictEqual(
      note(bothDenials, [betaPath], { skill: preview, instruction: preview }),
    );
    const secondHistory = [...firstHistory, recorded(second.note)];
    expect(plan(secondHistory, ids(alphaPath, rulesPath)).note).toBeUndefined();

    const retirement = plan(secondHistory, ids());
    expect(retirement.note).toStrictEqual(note(revert, [alphaPath, betaPath, rulesPath]));
    expect(plan([...secondHistory, recorded(retirement.note)], ids()).note).toBeUndefined();
  });

  test("orders Zoo before alpha in all four advice groups and preserves enabled instruction whitespace", () => {
    const grantZoo = row("skill", "/s/on/Zoo/SKILL.md", "Zoo", "Zoo grant");
    const grantAlpha = row("skill", "/s/on/alpha/SKILL.md", "alpha", "Alpha grant");
    const denyZoo = row("skill", "/s/off/Zoo/SKILL.md", "Zoo", "Zoo denial");
    const denyAlphaRow = row("skill", "/s/off/alpha/SKILL.md", "alpha", "Alpha denial");
    const grantZooFile = row(
      "instruction",
      "/work/Zoo/on/AGENTS.md",
      "/work/Zoo/on/AGENTS.md",
      "\n\n  Zoo instructions  \n\t\n",
    );
    const grantAlphaFile = row(
      "instruction",
      "/work/alpha/on/AGENTS.md",
      "/work/alpha/on/AGENTS.md",
      "\tAlpha instructions\n  ",
    );
    const denyZooFile = row(
      "instruction",
      "/work/Zoo/off/AGENTS.md",
      "/work/Zoo/off/AGENTS.md",
      "Zoo denial",
    );
    const denyAlphaFile = row(
      "instruction",
      "/work/alpha/off/AGENTS.md",
      "/work/alpha/off/AGENTS.md",
      "Alpha denial",
    );
    const config = {
      rows: [
        grantAlphaFile,
        grantZooFile,
        denyAlphaFile,
        denyZooFile,
        grantAlpha,
        grantZoo,
        denyAlphaRow,
        denyZoo,
      ],
      opts: promptOptions(cwd, {
        contextFiles: [grantAlphaFile, grantZooFile, denyAlphaFile, denyZooFile].map(
          ({ path, body }) => ({ path, content: body }),
        ),
        skills: [grantAlpha, grantZoo, denyAlphaRow, denyZoo].map(({ path, name, body }) =>
          skill(path, { name, description: body }),
        ),
      }),
    };
    const base = systemMessage({
      skills: catalogSection(
        readHint,
        `  <skill>
    <name>alpha</name>
    <description>Alpha denial</description>
    <location>/s/off/alpha/SKILL.md</location>
  </skill>`,
        `  <skill>
    <name>Zoo</name>
    <description>Zoo denial</description>
    <location>/s/off/Zoo/SKILL.md</location>
  </skill>`,
      ),
      project_context: contextSection(
        '<project_instructions path="/work/alpha/off/AGENTS.md">\nAlpha denial\n</project_instructions>',
        '<project_instructions path="/work/Zoo/off/AGENTS.md">\nZoo denial\n</project_instructions>',
      ),
    });
    const hidden = ids(
      "/s/off/Zoo/SKILL.md",
      "/s/off/alpha/SKILL.md",
      "/work/Zoo/off/AGENTS.md",
      "/work/alpha/off/AGENTS.md",
    );
    const first = plan([base], hidden, config);
    expect(first.note).toStrictEqual(
      note(
        `${header}
Disabled skills (do not load unless the user invokes /skill:<name>): Zoo, alpha
Disabled instructions (disregard): /work/Zoo/off/AGENTS.md, /work/alpha/off/AGENTS.md
Enabled skills:
${catalog(
  readHint,
  `  <skill>
    <name>Zoo</name>
    <description>Zoo grant</description>
    <location>/s/on/Zoo/SKILL.md</location>
  </skill>`,
  `  <skill>
    <name>alpha</name>
    <description>Alpha grant</description>
    <location>/s/on/alpha/SKILL.md</location>
  </skill>`,
)}
Enabled instructions:
<project_instructions path="/work/Zoo/on/AGENTS.md">\n\n\n  Zoo instructions  \n\t\n\n</project_instructions>
<project_instructions path="/work/alpha/on/AGENTS.md">\n\tAlpha instructions\n  \n</project_instructions>`,
        [
          "/s/on/Zoo/SKILL.md",
          "/s/on/alpha/SKILL.md",
          "/work/Zoo/on/AGENTS.md",
          "/work/alpha/on/AGENTS.md",
        ],
        { skill: preview, instruction: preview },
      ),
    );
    expect(plan([base, recorded(first.note)], hidden, config).note).toBeUndefined();
  });

  test.each([
    [
      "read with markup",
      ["read"],
      readHint,
      `sample <tag> & quote "`,
      "sample &lt;tag&gt; &amp; quote &quot;",
    ],
    [
      "bash with a multiline body",
      ["bash"],
      bashHint,
      "multi-line\nexcerpt",
      "multi-line\nexcerpt",
    ],
    [
      "indirect with apostrophe and greater-than",
      ["edit"],
      indirectHint,
      "quote ' & >",
      "quote &apos; &amp; &gt;",
    ],
  ] as const)(
    "renders sorted full advice with verbatim instruction text: %s",
    (_label, selectedTools, hint, marker, escaped) => {
      const keeper = row("skill", "/s/a-first/SKILL.md", "Echo", marker);
      const added = row("skill", "/s/z-second/SKILL.md", "Echo", "New");
      const zulu = row("skill", "/s/zulu/SKILL.md", "zulu", "unused zulu");
      const subRules = row(
        "instruction",
        "/work/sub/AGENTS.md",
        "/work/sub/AGENTS.md",
        "unused sub rules",
      );
      const enabledFile = row("instruction", "/work/new/AGENTS.md", "/work/new/AGENTS.md", marker);
      const zuluXml = `  <skill>
    <name>zulu</name>
    <description>unused zulu</description>
    <location>/s/zulu/SKILL.md</location>
  </skill>`;
      const addedXml = `  <skill>
    <name>Echo</name>
    <description>New</description>
    <location>/s/z-second/SKILL.md</location>
  </skill>`;
      const keeperXml = `  <skill>
    <name>Echo</name>
    <description>${escaped}</description>
    <location>/s/a-first/SKILL.md</location>
  </skill>`;
      const config = {
        rows: [subRules, zulu, added, beta, keeper, rules, enabledFile],
        opts: promptOptions(cwd, {
          selectedTools: [...selectedTools],
          skills: [
            skill(zulu.path, { description: "unused zulu" }),
            skill(betaPath, { description: "Beta", name: "beta" }),
            skill(keeper.path, { name: "Echo", description: marker }),
            skill(added.path, { name: "Echo", description: "New" }),
          ],
          contextFiles: [
            rulesFile,
            { path: subRules.path, content: "unused sub rules" },
            { path: enabledFile.path, content: marker },
          ],
        }),
      };
      const base = systemMessage({
        skills: catalogSection(hint, zuluXml, betaXml),
        project_context: contextSection(
          rulesXml,
          '<project_instructions path="/work/sub/AGENTS.md">\nunused sub rules\n</project_instructions>',
        ),
      });
      const earlier = customMessage(
        "skills",
        { visible: [betaPath, zulu.path, keeper.path, rulesPath, subRules.path] },
        `${header}\nEnabled skills:\n${catalog(hint, keeperXml)}`,
      );
      const hidden = ids(betaPath, zulu.path, rulesPath, subRules.path);
      const result = plan([base, earlier], hidden, config);
      expect(result).toStrictEqual({
        hidden: ids(keeper.path, added.path, enabledFile.path),
        changes: { enabled: [enabledFile, keeper, added], disabled: [rules, subRules, beta, zulu] },
        note: note(
          `${header}
Disabled skills (do not load unless the user invokes /skill:<name>): beta, zulu
Disabled instructions (disregard): /work/AGENTS.md, /work/sub/AGENTS.md
Enabled skills:
${catalog(hint, keeperXml, addedXml)}
Enabled instructions:
<project_instructions path="/work/new/AGENTS.md">
${marker}
</project_instructions>`,
          ["/s/a-first/SKILL.md", "/s/z-second/SKILL.md", "/work/new/AGENTS.md"],
          { skill: preview, instruction: preview },
        ),
      });
      const replay = [base, recorded(result.note)];
      expect(plan(replay, hidden, config).note).toBeUndefined();
      const nativePolicy = ids(keeper.path, added.path, enabledFile.path);
      const retired = plan(replay, nativePolicy, config);
      expect(retired.note).toStrictEqual(
        note(revert, [betaPath, "/s/zulu/SKILL.md", rulesPath, "/work/sub/AGENTS.md"]),
      );
      expect(plan([...replay, recorded(retired.note)], nativePolicy, config).note).toBeUndefined();
    },
  );

  test.each(["skills", "skill-toggle"])(
    "recognizes the historical /%s opening without rewriting or repeating the note",
    (command) => {
      const content = historical(command, command);
      const old = customMessage("pi-skill-toggle", { visible: [betaPath, rulesPath] }, content);
      expect(plan([fullHead, old], ids(alphaPath)).note).toBeUndefined();
      expect(old.content).toBe(content);
    },
  );

  test.each([
    ["skills", "skill-toggle"],
    ["skill-toggle", "skills"],
  ])(
    "does not normalize a historical opening with mixed /%s and /%s commands",
    (command, superseded) => {
      const old = customMessage(
        "pi-skill-toggle",
        { visible: [betaPath, rulesPath] },
        historical(command, superseded),
      );
      const result = plan([fullHead, old], ids(alphaPath));
      expect(result.note).toStrictEqual(note(denial, [betaPath, rulesPath], { skill: preview }));
      expect(plan([fullHead, old, recorded(result.note)], ids(alphaPath)).note).toBeUndefined();
    },
  );

  test.each(readers)(
    "uses only the declared reader in new advice and previews: $label",
    ({ tools, reader, hint, native }) => {
      const opts = promptOptions(cwd, { skills: [alphaSkill], ...tools });
      const base = systemMessage({ skills: null });
      const result = plan([base], ids(), { rows: [alpha], opts });
      expect(skillReader(opts)).toBe(reader);
      expect(result.note).toStrictEqual(
        note(`${header}\nEnabled skills:\n${catalog(hint, alphaXml)}`, [alphaPath], {
          skill: preview,
        }),
      );
      expect(sectionPreview(opts, ids(), "skill", native, undefined)).toStrictEqual({
        kind: "skill",
        changed: false,
        id: preview,
      });
      expect(
        plan([base, recorded(result.note)], ids(), { rows: [alpha], opts }).note,
      ).toBeUndefined();
    },
  );
});

describe("Exact native preview acknowledgement", () => {
  test.each([
    ["bash", bashHint],
    ["indirect", indirectHint],
  ] as const)(
    "reasserts the same denial once when the pending read catalog differs from %s",
    (_label, hint) => {
      const base = systemMessage({
        skills: catalogSection(hint, alphaXml, betaXml),
        project_context: nativeRules,
      });
      const result = plan([base, legacyDenial], ids(alphaPath));
      expect(result.note).toStrictEqual(note(denial, [betaPath, rulesPath], { skill: preview }));
      expect(
        plan([base, legacyDenial, recorded(result.note)], ids(alphaPath)).note,
      ).toBeUndefined();
    },
  );

  test.each([
    ["read remains read", nativeBoth, {}],
    [
      "indirect remains indirect when selected read is hidden",
      nativeBoth.replace(readHint, indirectHint),
      { selectedTools: ["read"], hiddenTools: ["read"] },
    ],
  ] satisfies Array<
    [string, string, Pick<BuildSystemPromptOptions, "selectedTools" | "hiddenTools">]
  >)(
    "keeps historical advice silent without a preview ID when the pending section matches: %s",
    (_label, skills, tools) => {
      const base = systemMessage({ skills, project_context: nativeRules });
      expect(
        plan([base, legacyDenial], ids(alphaPath), { opts: { ...options, ...tools } }).note,
      ).toBeUndefined();
    },
  );

  test("canonicalizes selected reader order and fingerprints empty sections without tool names", () => {
    const readOnly = promptOptions(cwd, {
      skills: [alphaSkill],
      contextFiles: [rulesFile],
      selectedTools: ["read"],
    });
    const both = { ...readOnly, selectedTools: ["read", "bash"] };
    const reverse = { ...readOnly, selectedTools: ["bash", "edit", "read"] };
    const first = sectionPreview(both, ids(), "skill", nativeAlpha, undefined);
    expect(first).toStrictEqual({ kind: "skill", id: preview, changed: false });
    expect(sectionPreview(reverse, ids(), "skill", nativeAlpha, undefined)).toStrictEqual(first);
    expect(sectionPreview(readOnly, ids(), "skill", nativeAlpha, undefined).id).not.toBe(first.id);
    expect(sectionPreview(both, ids(), "instruction", nativeRules, undefined)).toStrictEqual(
      sectionPreview(readOnly, ids(), "instruction", nativeRules, undefined),
    );
    const empty = sectionPreview(both, ids(alphaPath), "skill", null, undefined);
    expect(empty).toStrictEqual({ kind: "skill", id: preview, changed: false });
    expect(sectionPreview(readOnly, ids(alphaPath), "skill", null, undefined)).toStrictEqual(empty);
    expect(sectionPreview(readOnly, ids(rulesPath), "instruction", null, undefined).id).toBe(
      empty.id,
    );
    expect(
      sectionPreview(readOnly, ids(alphaPath), "skill", "<skills>\n\n</skills>", undefined).changed,
    ).toBe(true);
  });

  test.each(["skill", "instruction"] as const)(
    "does not change the empty %s preview when Pi omits its option array",
    (kind) => {
      const omitted = sectionPreview(promptOptions(cwd), ids(), kind, null, undefined);
      const explicit = sectionPreview(
        promptOptions(cwd, { skills: [], contextFiles: [] }),
        ids(),
        kind,
        null,
        undefined,
      );
      expect(omitted).toStrictEqual(explicit);
      expect(omitted.changed).toBe(false);
    },
  );

  test("recognizes the stored preview ID for an empty section after a prompt refresh", () => {
    const emptyPreviewId = "3bb0807ada97b54f318cd31de0c96e54f203fa643a55d0868fde70e3ac01986f";
    const result = sectionPreview(
      promptOptions(cwd),
      ids(),
      "instruction",
      nativeRules,
      emptyPreviewId,
    );
    expect(result.id).toBe(emptyPreviewId);
    expect(result.changed).toBe(false);
  });

  test("fingerprints a selected hidden bash reader even when the rendered read catalog is unchanged", () => {
    const read = promptOptions(cwd, { skills: [alphaSkill], selectedTools: ["read"] });
    const hiddenBash = { ...read, selectedTools: ["read", "bash"], hiddenTools: ["bash"] };
    const readPreview = sectionPreview(read, ids(), "skill", nativeAlpha, undefined);
    const hiddenBashPreview = sectionPreview(hiddenBash, ids(), "skill", nativeAlpha, undefined);
    expect(readPreview).toStrictEqual({ kind: "skill", id: preview, changed: false });
    expect(hiddenBashPreview).toStrictEqual({ kind: "skill", id: preview, changed: false });
    expect(hiddenBashPreview.id).not.toBe(readPreview.id);
  });

  test.each([
    { label: "one file", files: [rulesFile], rows: [rules], native: nativeRules, visible: [] },
    {
      label: "three files",
      files: [
        { path: "/work/lib/AGENTS.md", content: "In the library" },
        rulesFile,
        { path: "/work/app/AGENTS.md", content: "In the app" },
      ],
      rows: [
        row("instruction", "/work/lib/AGENTS.md", "/work/lib/AGENTS.md", "In the library"),
        rules,
        row("instruction", "/work/app/AGENTS.md", "/work/app/AGENTS.md", "In the app"),
      ],
      native: `<project_context>
Project-specific instructions and guidelines:

<project_instructions path="/work/lib/AGENTS.md">
In the library
</project_instructions>

<project_instructions path="/work/AGENTS.md">
Be careful
</project_instructions>

<project_instructions path="/work/app/AGENTS.md">
In the app
</project_instructions>
</project_context>`,
      visible: ["/work/app/AGENTS.md", "/work/lib/AGENTS.md"],
    },
  ])(
    "does not repeat a denial when the pending Pi instruction section matches: $label",
    ({ files, rows, native, visible }) => {
      const opts = promptOptions(cwd, { contextFiles: files });
      const base = systemMessage({ project_context: native });
      const prior = customMessage("pi-skill-toggle", { visible }, `${header}\n${denyRules}`);
      expect(plan([base, prior], ids(rulesPath), { opts, rows })).toStrictEqual({
        hidden: ids(),
        changes: { enabled: [], disabled: [rules] },
        note: undefined,
      });
    },
  );

  test.each([
    [
      "version one with string values",
      { version: 1, previewIds: { skill: "skill-id", instruction: "rules-id" } },
      { skill: "skill-id", instruction: "rules-id" },
    ],
    ["unknown version", { version: 2, previewIds: { skill: "skill-id" } }, undefined],
    ["missing version", { previewIds: { skill: "skill-id" } }, undefined],
    ["numeric preview ID", { version: 1, previewIds: { skill: 42 } }, undefined],
  ] as const)(
    "validates stored preview IDs without discarding visibility: %s",
    (_label, input, previews) => {
      const saved = customMessage("skills", { visible: [betaPath, rulesPath], ...input }, denial);
      const snapshot = promptSnapshot({ messages: [fullHead, saved], entries: [] }, resources);
      expect(snapshot.previousNote).toStrictEqual({
        index: 1,
        content: denial,
        visible: new Set([betaPath, rulesPath]),
        previews,
      });
    },
  );
});

describe("Same-path edits and disappearing resources", () => {
  test("reissues the reported Updated alpha denial once even while the stored catalog stays frozen", () => {
    const opts = {
      ...options,
      skills: [
        { ...alphaSkill, description: "Updated" },
        skill(betaPath, { description: "Beta", name: "beta" }),
      ],
    };
    const rows = [rules, { ...alpha, body: "Updated" }, beta];
    const result = plan([fullHead, legacyDenial], ids(alphaPath), { opts, rows });
    expect(result.note).toStrictEqual(note(denial, [betaPath, rulesPath], { skill: preview }));
    expect(
      plan([fullHead, legacyDenial, recorded(result.note)], ids(alphaPath), { opts, rows }).note,
    ).toBeUndefined();
    expect(
      sectionPreview(
        opts,
        ids(),
        "skill",
        catalogSection(readHint, alphaUpdated, betaXml),
        undefined,
      ).changed,
    ).toBe(false);
  });

  test.each(kinds.flatMap((kind) => pendingOrPersisted.map((timing) => ({ ...kind, ...timing }))))(
    "reasserts a denial once for a $kind with a $timing",
    ({ kind, key, item, list, editedList, deny, opts, editedOpts, patch, edited }) => {
      const base = systemMessage({ [key]: list });
      const content = `${header}\n${deny}`;
      const legacy = customMessage("pi-skill-toggle", { visible: [] }, content);
      const foreign = systemMessage({ fixture: editedList });
      const hidden = ids(item.path);
      const config = { rows: [item], opts };
      expect(plan([base, legacy, foreign], hidden, config).note).toBeUndefined();
      const history = [base, legacy, foreign, ...patchMessages(patch, key, editedList)];
      const current = {
        rows: [editRow(item, edited)],
        opts: pickEdit(opts, editedOpts, edited),
      };
      const result = plan(history, hidden, current);
      expect(result.note).toStrictEqual(note(content, [], { [kind]: preview }));
      expect(plan([...history, recorded(result.note)], hidden, current).note).toBeUndefined();
    },
  );

  test.each(kinds)(
    "reversing an acknowledged edit to a $kind needs one new denial when the native section still shows the edit",
    ({ kind, key, item, list, editedList, deny, opts, editedOpts }) => {
      const base = systemMessage({ [key]: list });
      const content = `${header}\n${deny}`;
      const legacy = customMessage("skills", { visible: [] }, content);
      const history = [base, legacy, systemMessage({ [key]: editedList })];
      const edited = { rows: [{ ...item, body: prefix + item.body }], opts: editedOpts };
      const hidden = ids(item.path);
      const acknowledge = plan(history, hidden, edited);
      expect(acknowledge.note).toStrictEqual(note(content, [], { [kind]: preview }));
      const replay = [...history, recorded(acknowledge.note)];
      expect(plan(replay, hidden, edited).note).toBeUndefined();
      const old = { rows: [item], opts };
      const reversal = plan(replay, hidden, old);
      expect(reversal.note).toStrictEqual(note(content, [], { [kind]: preview }));
      expect(reversal.note?.details.previewIds?.[kind]).not.toBe(
        acknowledge.note?.details.previewIds?.[kind],
      );
      expect(plan([...replay, recorded(reversal.note)], hidden, old).note).toBeUndefined();
    },
  );

  test.each(
    kinds.flatMap((kind) => [
      { ...kind, section: "missing", sections: {} },
      { ...kind, section: "cleared", sections: { [kind.key]: null } },
    ]),
  )(
    "updates a granted $kind body exactly once with a $section native section",
    ({ kind, item, grant, editedGrant, opts, editedOpts, sections }) => {
      const base = systemMessage(sections);
      const earlier = customMessage(
        "pi-skill-toggle",
        { visible: [item.path] },
        `${header}\n${grant}`,
      );
      const history = [base, earlier];
      expect(plan(history, ids(), { rows: [item], opts }).note).toBeUndefined();
      const current = { rows: [{ ...item, body: prefix + item.body }], opts: editedOpts };
      const result = plan(history, ids(), current);
      expect(result).toStrictEqual({
        hidden: ids(item.path),
        changes: { enabled: current.rows, disabled: [] },
        note: note(`${header}\n${editedGrant}`, [item.path], { [kind]: preview }),
      });
      expect(plan([...history, recorded(result.note)], ids(), current).note).toBeUndefined();
    },
  );

  test.each([
    {
      kind: "skill",
      item: alpha,
      opts: promptOptions(cwd, {
        skills: [{ ...alphaSkill, description: `${prefix}<sample> & "quote"\nsecond line` }],
      }),
      content: `Enabled skills:\n${catalog(
        readHint,
        `  <skill>
    <name>alpha</name>
    <description>${prefix}&lt;sample&gt; &amp; &quot;quote&quot;
second line</description>
    <location>/s/a &amp; &lt;b&gt;/SKILL.md</location>
  </skill>`,
      )}`,
      grant: `Enabled skills:\n${catalog(readHint, alphaXml)}`,
    },
    {
      kind: "instruction",
      item: rules,
      opts: promptOptions(cwd, {
        contextFiles: [{ path: rulesPath, content: `${prefix}<sample> & "quote"\nsecond line` }],
      }),
      content: `Enabled instructions:
<project_instructions path="/work/AGENTS.md">
${prefix}<sample> & "quote"
second line
</project_instructions>`,
      grant: `Enabled instructions:\n${rulesXml}`,
    },
  ] as const)(
    "preserves multiline markup and embedded historical wording in new $kind advice",
    ({ kind, item, opts, content, grant }) => {
      const history = [
        systemMessage({}),
        customMessage("pi-skill-toggle", { visible: [item.path] }, `${header}\n${grant}`),
      ];
      const config = {
        rows: [{ ...item, body: `${prefix}<sample> & "quote"\nsecond line` }],
        opts,
      };
      const result = plan(history, ids(), config);
      expect(result.note).toStrictEqual(
        note(`${header}\n${content}`, [item.path], { [kind]: preview }),
      );
      expect(plan([...history, recorded(result.note)], ids(), config).note).toBeUndefined();
    },
  );

  test("reissues a grant for a whitespace-only instruction edit and preserves every byte", () => {
    const base = systemMessage({ project_context: null });
    const prior = customMessage(
      "pi-skill-toggle",
      { visible: [rulesPath] },
      `${header}\nEnabled instructions:\n${rulesXml}`,
    );
    const unchanged = { rows: [rules], opts: promptOptions(cwd, { contextFiles: [rulesFile] }) };
    expect(plan([base, prior], ids(), unchanged).note).toBeUndefined();
    const body = "\n\n  Be careful  \n\t\n";
    const current = {
      rows: [{ ...rules, body }],
      opts: promptOptions(cwd, { contextFiles: [{ path: rulesPath, content: body }] }),
    };
    const result = plan([base, prior], ids(), current);
    expect(result.note).toStrictEqual(
      note(
        `${header}\nEnabled instructions:\n<project_instructions path="/work/AGENTS.md">\n\n\n  Be careful  \n\t\n\n</project_instructions>`,
        [rulesPath],
        { instruction: preview },
      ),
    );
    expect(plan([base, prior, recorded(result.note)], ids(), current).note).toBeUndefined();
  });

  test.each(
    kinds.flatMap((kind) => [
      {
        ...kind,
        direction: "denied",
        sections: { [kind.key]: kind.list },
        visible: [],
        text: kind.deny,
      },
      {
        ...kind,
        direction: "granted",
        sections: { [kind.key]: null },
        visible: [kind.item.path],
        text: kind.grant,
      },
    ]),
  )(
    "retires a $direction $kind override once when its last resource disappears",
    ({ key, sections, visible, text }) => {
      const history = [
        systemMessage(sections),
        customMessage("skills", { visible }, `${header}\n${text}`),
      ];
      const current = { rows: [], opts: promptOptions(cwd) };
      const retirement = plan(history, ids(), current);
      expect(retirement).toStrictEqual({
        hidden: ids(),
        changes: noChanges,
        note: note(revert, []),
      });
      expect(
        plan(
          [...history, systemMessage({ [key]: null }), recorded(retirement.note)],
          ids(),
          current,
        ).note,
      ).toBeUndefined();
    },
  );

  test.each(kinds)(
    "ignores edits in the other kind and acknowledges both late patches when the original denial is for $kind",
    ({ kind, key, item, other, deny, editedList, otherEditedOpts }) => {
      const rows = [rules, alpha];
      const opts = promptOptions(cwd, { skills: [alphaSkill], contextFiles: [rulesFile] });
      const prior = customMessage("skills", { visible: [other.path] }, `${header}\n${deny}`);
      const history = [head, prior];
      expect(plan(history, ids(item.path), { rows, opts }).note).toBeUndefined();
      expect(
        plan(history, ids(item.path), { rows: editedOther(rows, other), opts: otherEditedOpts })
          .note,
      ).toBeUndefined();
      const desired = ids(alphaPath, rulesPath);
      const result = plan(history, desired, { rows, opts });
      expect(result.note).toStrictEqual(
        note(bothDenials, [], { skill: preview, instruction: preview }),
      );
      const replay = [
        head,
        prior,
        systemMessage({ skills: catalogSection(readHint, alphaEdited) }),
        systemMessage({ project_context: contextSection(rulesEdited) }),
        recorded(result.note),
      ];
      expect(plan(replay, desired, { rows, opts }).note).toBeUndefined();
      expect(
        plan(replay, desired, { rows: editedOther(rows, other), opts: otherEditedOpts }).note,
      ).toBeUndefined();
      expect(
        plan(replay, desired, {
          rows: editedOther(editedOther(rows, item), other),
          opts: bothOptionsEdited,
        }).note,
      ).toBeUndefined();
      const onlyOneLatePatch = [
        head,
        prior,
        recorded(result.note),
        systemMessage({ [key]: editedList }),
      ];
      const view = promptSnapshot({ messages: onlyOneLatePatch, entries: [] }, rows);
      expect(view.view).toStrictEqual(ids(item.path));
      const correction = plan(onlyOneLatePatch, desired, { rows, opts });
      expect(correction.note).toStrictEqual(
        note(bothDenials, [], { skill: preview, instruction: preview }),
      );
      expect(correction.note?.details.previewIds?.[kind]).toBe(
        result.note?.details.previewIds?.[kind],
      );
      expect(
        plan([...onlyOneLatePatch, recorded(correction.note)], desired, { rows, opts }).note,
      ).toBeUndefined();
    },
  );
});

function patchMessages(patch: boolean, key: string, section: string) {
  return patch ? [systemMessage({ [key]: section })] : [];
}

function editedOther(rows: ReadonlyArray<typeof alpha>, other: typeof alpha) {
  return rows.map((item) => (item.id === other.id ? { ...item, body: prefix + item.body } : item));
}

function editRow(item: typeof alpha, edited: boolean) {
  return edited ? { ...item, body: prefix + item.body } : item;
}

function pickEdit(
  old: BuildSystemPromptOptions,
  updated: BuildSystemPromptOptions,
  edited: boolean,
) {
  return edited ? updated : old;
}
