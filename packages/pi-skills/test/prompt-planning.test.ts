import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { promptSnapshot } from "../prompt-epoch.ts";
import { hideResources } from "../prompt-filter.ts";
import { canRefreshSkills } from "../prompt-view.ts";
import {
  alpha,
  alphaPath,
  alphaSkill,
  alphaXml,
  answer,
  answered,
  beta,
  betaPath,
  betaXml,
  catalog,
  cwd,
  denyAlpha,
  denyRules,
  fullHead,
  head,
  header,
  ids,
  nativeAlpha,
  nativeBeta,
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
  rulesPath,
  rulesFile,
  rulesXml,
  select,
  entry,
  switched,
} from "./prompt-fixtures.ts";
import { customMessage, promptOptions, skill, systemMessage } from "./support/inputs.ts";

const manual = "/s/manual/SKILL.md";
const unknown = "/unknown/SKILL.md";
const capable = { provider: "openai", compat: { supportsMidConvoSystemMessages: true } } as const;
const grantBeta = `Enabled skills:\n${catalog(readHint, betaXml)}`;

const legacyDenial = customMessage(
  "pi-skill-toggle",
  { visible: [betaPath, rulesPath] },
  `${header}\n${denyAlpha}`,
);

describe("Prompt planning across cache epochs", () => {
  test.each([
    [
      "saved disable before the first prompt",
      ids("/s/api-design/SKILL.md", manual),
      ["/s/api-design/SKILL.md", manual],
    ],
    ["loaded empty choices", ids(), []],
    ["unavailable choices", undefined, []],
  ] as const)(
    "applies initial visibility without emitting advice: %s",
    (_label, hidden, expected) => {
      const apiDesign = row("skill", "/s/api-design/SKILL.md", "api-design", "API design");
      const opts = promptOptions(cwd, {
        skills: [skill("/s/api-design/SKILL.md", { description: "API design" })],
      });
      expect(plan([], hidden, { rows: [apiDesign, rules], opts })).toStrictEqual({
        hidden: new Set(expected),
        changes: noChanges,
        note: undefined,
      });
    },
  );

  test("keeps api-design out of the first private prompt with no follow-up note", () => {
    const apiPath = "/s/api-design/SKILL.md";
    const apiSkill = skill(apiPath, { description: "API design" });
    const opts = promptOptions(cwd, { skills: [apiSkill, alphaSkill], contextFiles: [rulesFile] });
    const config = {
      rows: [row("skill", apiPath, "api-design", "API design"), alpha, rules],
      opts,
    };
    const hidden = ids(apiPath);
    const initial = plan([], hidden, config);
    const prompt = { ...opts };
    const hiddenPaths = new Set<string>(initial.hidden);
    hideResources(prompt, (path) => hiddenPaths.has(path));
    expect(prompt.skills).toStrictEqual([alphaSkill]);
    expect(prompt.contextFiles).toStrictEqual([rulesFile]);
    expect(initial.note).toBeUndefined();
    expect(plan([head, answer], hidden, config)).toStrictEqual({
      hidden: ids(apiPath),
      changes: noChanges,
      note: undefined,
    });
  });

  test.each([
    ["frozen", [], false],
    ["native refresh available", [], true],
    ["model switched", switched, true],
  ] as const)(
    "failed load preserves native membership rather than advice or defaults: %s",
    (_label, entries, refreshSkills) => {
      const history = [
        head,
        customMessage("skills", { visible: [alphaPath] }, `${header}\n${denyRules}`),
      ];
      expect(plan(history, undefined, { entries, refreshSkills })).toStrictEqual({
        hidden: ids(betaPath),
        changes: noChanges,
        note: undefined,
      });
      const recovered = plan(history, ids(betaPath), { entries, refreshSkills });
      expect(recovered).toStrictEqual({
        hidden: ids(betaPath),
        changes: noChanges,
        note: note(revert, [alphaPath, rulesPath]),
      });
      expect(plan([...history, recorded(recovered.note)], ids(betaPath)).note).toBeUndefined();
    },
  );

  test("freezes both native lists, retains hidden out-of-view IDs, and expresses editable changes as full advice", () => {
    const hidden = ids(manual, alphaPath, unknown);
    const first = plan([head], hidden);
    expect(first).toStrictEqual({
      hidden: ids(manual, betaPath, unknown),
      changes: { enabled: [beta], disabled: [alpha] },
      note: note(`${header}\n${denyAlpha}\n${grantBeta}`, [betaPath, rulesPath], {
        skill: preview,
      }),
    });
    expect(plan([head, recorded(first.note)], hidden)).toStrictEqual({
      hidden: ids(manual, betaPath, unknown),
      changes: { enabled: [beta], disabled: [alpha] },
      note: undefined,
    });
    expect(plan([head], ids(manual, betaPath, unknown)).note).toBeUndefined();
  });

  test.each([
    ["default readers", capable, {}, true],
    ["read", capable, { selectedTools: ["read"] }, true],
    ["bash", capable, { selectedTools: ["bash"] }, true],
    [
      "selected but hidden reader",
      capable,
      { selectedTools: ["read"], hiddenTools: ["read"] },
      true,
    ],
    ["no selected tools", capable, { selectedTools: [] }, false],
    ["only a non-reader", capable, { selectedTools: ["edit"] }, false],
    [
      "false capability",
      { provider: "openai", compat: { supportsMidConvoSystemMessages: false } },
      {},
      false,
    ],
    ["absent capability flag", { provider: "openai", compat: {} }, {}, false],
    ["absent compatibility", { provider: "openai" }, {}, false],
    ["absent model", undefined, {}, false],
    ["another provider with the same capability", { ...capable, provider: "anthropic" }, {}, false],
  ] satisfies Array<
    [
      string,
      Parameters<typeof canRefreshSkills>[0],
      Pick<BuildSystemPromptOptions, "selectedTools" | "hiddenTools">,
      boolean,
    ]
  >)(
    "restricts mid-conversation native skill changes to eligible models and tools: %s",
    (_label, model, tools, expected) => {
      const opts = { ...options, ...tools };
      expect(canRefreshSkills(model, opts)).toBe(expected);
    },
  );

  test("refreshes skills without a catalog-only note and still advises frozen instruction changes", () => {
    const refreshSkills = canRefreshSkills(capable, options);
    expect(plan([head], ids(alphaPath), { refreshSkills })).toStrictEqual({
      hidden: ids(alphaPath),
      changes: noChanges,
      note: undefined,
    });
    const desired = ids(alphaPath, rulesPath);
    const result = plan([head], desired, { refreshSkills });
    expect(result).toStrictEqual({
      hidden: ids(alphaPath),
      changes: { enabled: [], disabled: [rules] },
      note: note(`${header}\n${denyRules}`, [betaPath], { instruction: preview }),
    });
    expect(
      plan([head, systemMessage({ skills: nativeBeta }), recorded(result.note)], desired, {
        refreshSkills,
      }).note,
    ).toBeUndefined();
  });

  test.each([
    [
      "advice differs from the switched prompt",
      customMessage("skills", { visible: [alphaPath] }, `${header}\n${denyRules}`),
      switched,
      false,
    ],
    [
      "advice already matches the switched OpenAI prompt",
      customMessage(
        "skills",
        { visible: [betaPath, rulesPath] },
        `${header}\n${denyAlpha}\n${grantBeta}`,
      ),
      [answered, select("openai", "gpt")],
      true,
    ],
  ] as const)(
    "retires existing advice once when a model switch applies the saved choices: %s",
    (_label, prior, entries, refreshSkills) => {
      const desired = ids(alphaPath);
      const result = plan([head, prior, answer], desired, { entries, refreshSkills });
      expect(result).toStrictEqual({
        hidden: ids(alphaPath),
        changes: noChanges,
        note: note(revert, [betaPath, rulesPath]),
      });
      const replay = [
        head,
        prior,
        answer,
        systemMessage({ skills: nativeBeta }),
        recorded(result.note),
      ];
      expect(plan(replay, desired, { refreshSkills }).note).toBeUndefined();
      expect(plan([head, answer], desired, { entries, refreshSkills }).note).toBeUndefined();
    },
  );

  test("retires an obsolete skill denial on native refresh and does not revive it on the next model switch", () => {
    const desired = ids(betaPath);
    const result = plan([fullHead, legacyDenial], desired, { refreshSkills: true });
    expect(result).toStrictEqual({
      hidden: ids(betaPath),
      changes: noChanges,
      note: note(revert, [alphaPath, rulesPath]),
    });
    const openAiAnswer = { ...answer, provider: "openai", model: "gpt" };
    const replay = [
      fullHead,
      legacyDenial,
      systemMessage({ skills: nativeAlpha }),
      recorded(result.note),
      openAiAnswer,
    ];
    const entries = [
      entry({ type: "message", message: openAiAnswer }),
      select("anthropic", "claude"),
    ];
    expect(plan(replay, desired, { refreshSkills: true }).note).toBeUndefined();
    expect(promptSnapshot({ messages: replay, entries }, resources).view).toStrictEqual(
      ids(alphaPath, rulesPath),
    );
    expect(plan(replay, desired, { entries })).toStrictEqual({
      hidden: ids(betaPath),
      changes: noChanges,
      note: undefined,
    });
  });
});

const authored = systemMessage({
  skills: "<skills>\nOther skills\n</skills>",
  project_context: `<project_context>\n${rulesXml}\n</project_context>`,
});
const authoredAdvice = `${header}\n${denyRules}\nEnabled skills:\n${catalog(readHint, alphaXml)}`;
const authoredNote = customMessage("skills", { visible: [alphaPath] }, authoredAdvice);
const authoredOptions = promptOptions(cwd, { skills: [alphaSkill], contextFiles: [rulesFile] });
const authoredRows = [rules, alpha];

describe("Advice after section replacement", () => {
  test("retires authored-section advice once when a switch replaces it with the generated listing and clears context", () => {
    const config = {
      rows: authoredRows,
      opts: { ...authoredOptions, sections: { project_context: "" } },
    };
    const desired = ids(rulesPath);
    const history = [authored, authoredNote, answer];
    expect(
      promptSnapshot({ messages: history, entries: switched }, authoredRows).view,
    ).toStrictEqual(ids(alphaPath));
    const result = plan(history, desired, { ...config, entries: switched });
    expect(result).toStrictEqual({
      hidden: ids(rulesPath),
      changes: noChanges,
      note: note(revert, [alphaPath]),
    });
    const replay = [
      ...history,
      systemMessage({ skills: nativeAlpha, project_context: null }),
      recorded(result.note),
    ];
    expect(promptSnapshot({ messages: replay, entries: [] }, authoredRows).view).toStrictEqual(
      ids(alphaPath),
    );
    expect(plan(replay, desired, config).note).toBeUndefined();
  });

  test("reconciles against the latest patch when the instructions are relisted", () => {
    const messages = [
      authored,
      authoredNote,
      systemMessage({ skills: nativeAlpha, project_context: nativeRules }),
    ];
    const config = { rows: authoredRows, opts: authoredOptions };
    expect(promptSnapshot({ messages, entries: [] }, config.rows).view).toStrictEqual(
      ids(alphaPath, rulesPath),
    );
    const result = plan(messages, ids(rulesPath), config);
    expect(result).toStrictEqual({
      hidden: ids(),
      changes: { enabled: [], disabled: [rules] },
      note: note(`${header}\n${denyRules}`, [alphaPath], { instruction: preview }),
    });
    expect(plan([...messages, recorded(result.note)], ids(rulesPath), config).note).toBeUndefined();
  });
});
