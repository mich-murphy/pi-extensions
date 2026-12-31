import { readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "node:process";
import { contentText, getSystemMessageText } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import type { InlineExtension, Skill } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, test } from "vitest";
import {
  emitReport,
  measure,
  patches,
  renderRequest,
  scenarioReport,
} from "./native-cache-report.ts";
import type { ScenarioReport } from "./native-cache-report.ts";
import { workspace, writeFile, writeSkill } from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { systemMessage, userMessage } from "./support/inputs.ts";
import { scriptedSdk } from "./support/sdk.ts";
import type { ScriptedSdk, SdkOptions } from "./support/sdk.ts";

const denial =
  "This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.\nDisabled skills (do not load unless the user invokes /skill:<name>): api-design";
const continuation = "Continue from the final conversation entry above.";
const statePath = (w: Workspace) => join(w.agentDir, "pi-skills.json");

function skillsFixture(w: Workspace) {
  const api = writeSkill(join(w.agentDir, "skills/api-design/SKILL.md"));
  const research = writeSkill(join(w.agentDir, "skills/research/SKILL.md"));
  const rules = writeFile(join(w.cwd, "AGENTS.md"), "Follow project rules.\n");
  const project = writeSkill(join(w.cwd, ".agents/skills/deploy/SKILL.md"));
  writeFile(join(w.cwd, "README.md"), "An ordinary README.\n");
  const save = (files: Record<string, string>) =>
    writeFile(statePath(w), JSON.stringify({ version: 7, files, repositories: {} }));
  return { api, research, rules, project, save };
}

function savedNotes(sdk: ScriptedSdk) {
  return sdk.session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom_message" && entry.customType === "skills" ? [entry] : [],
    );
}

function systemOf(messages: ReadonlyArray<Message>): string {
  const head = messages[0];
  return head?.role === "system" ? getSystemMessageText(head) : "";
}

function loadout(update: (skill: Skill) => Skill): InlineExtension {
  return (pi) => {
    pi.registerTool({
      name: "orchestrator",
      label: "Orchestrator",
      description: "A fixture that can invoke read indirectly.",
      parameters: { type: "object", properties: {} },
      prepareLoadout: () => ({ hiddenDeclarations: ["read"] }),
      execute: async () => ({ content: [{ type: "text", text: "Unused." }], details: {} }),
    });
    pi.on("before_agent_start", (event) => {
      pi.setActiveTools(["read", "orchestrator"]);
      event.systemPromptOptions.skills = event.systemPromptOptions.skills.map(update);
    });
  };
}

const benchmark =
  env.npm_lifecycle_event === "bench:skills-cache" || Boolean(env.PI_SKILL_TOGGLE_BENCH_OUT);
const steadyReports = new Map<string, ScenarioReport>();

function capture(sdk: ScriptedSdk, name: string, compaction: string | null = null): ScenarioReport {
  return scenarioReport(
    name,
    sdk.requests.map(({ messages }) => renderRequest(messages)),
    sdk.requests.at(-1)?.messages ?? [],
    savedNotes(sdk).map(({ content }) => contentText(content)),
    compaction,
  );
}

function recordSteady(report: () => ScenarioReport): void {
  if (benchmark) {
    const captured = report();
    steadyReports.set(captured.name, captured);
  }
}

function updateDescription(revise: boolean, item: Skill): Skill {
  return revise && item.name === "research"
    ? { ...item, description: "Revised description" }
    : item;
}

function messagesAt(sdk: ScriptedSdk, index: number): Array<Message> {
  return sdk.requests.at(index)?.messages ?? [];
}

function firstAndNewUsers(sdk: ScriptedSdk): Array<Array<string>> {
  return sdk.requests.map(({ messages }, index) =>
    messages
      .slice(index === 0 ? 0 : messagesAt(sdk, index - 1).length)
      .filter(({ role }) => role === "user")
      .map(({ content }) => contentText(content)),
  );
}

function sectionNames(sections: Record<string, string | null> | undefined): Array<string> {
  return Object.keys(sections ?? {});
}

async function sdkWithRead(w: Workspace, settings: NonNullable<SdkOptions["settings"]> = {}) {
  return scriptedSdk(w, {
    settings,
    tools: ["read"],
    script: (_request, index) =>
      index === 1 ? [{ name: "read", arguments: { path: "README.md" } }] : [],
  });
}

async function compact(sdk: ScriptedSdk): Promise<string> {
  try {
    await sdk.session.compact();
    return "ok";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function switchModel(sdk: ScriptedSdk) {
  const model = sdk.runtime.services.modelRuntime.getModel("skills-e2e", "scripted-v2");
  if (!model) {
    throw new Error("Missing offline switch target");
  }
  await sdk.session.setModel(model);
}

function benchmarkFixture(w: Workspace) {
  const { api, research, rules, project, save } = skillsFixture(w);
  const paths = {
    "api-design": api.filePath,
    "db-migrations": writeSkill(join(w.agentDir, "skills/db-migrations/SKILL.md")).filePath,
    research: research.filePath,
    "security-audit": writeSkill(join(w.agentDir, "skills/security-audit/SKILL.md")).filePath,
    deploy: project.filePath,
    "seed-data": writeSkill(join(w.cwd, ".agents/skills/seed-data/SKILL.md")).filePath,
    "project AGENTS.md": rules,
    "global AGENTS.md": writeFile(join(w.agentDir, "AGENTS.md"), "Follow global rules.\n"),
  };
  return { paths, save };
}

type Fixture = ReturnType<typeof benchmarkFixture>;
type Choices = ReadonlyArray<readonly [keyof Fixture["paths"], "enabled" | "disabled"]>;
type Step = Choices | "compact" | "switch model" | "fail load";
type Scenario = {
  name: string;
  before?: Partial<Record<number, ReadonlyArray<Step>>>;
};

function choices(
  value: Choices[number][1],
  ...resources: ReadonlyArray<keyof Fixture["paths"]>
): Choices {
  return resources.map((resource) => [resource, value]);
}

const defaults: Choices = [];
const apiOff = choices("disabled", "api-design");
const researchOff = choices("disabled", "research");
const securityOff = choices("disabled", "security-audit");
const steady: Scenario = { name: "a-steady" };
const early: Scenario = { name: "k-toggle-before-first-prompt", before: { 1: [apiOff] } };
const scenarios: ReadonlyArray<Scenario> = [
  steady,
  { name: "b-global-skill-off", before: { 4: [apiOff] } },
  { name: "c-project-skill-on", before: { 4: [choices("enabled", "deploy")] } },
  { name: "d-instruction-off", before: { 4: [choices("disabled", "project AGENTS.md")] } },
  {
    name: "e-batch-toggles",
    before: {
      1: [choices("enabled", "seed-data")],
      4: [choices("disabled", "api-design", "db-migrations", "seed-data", "global AGENTS.md")],
    },
  },
  { name: "f-toggle-and-back", before: { 4: [researchOff], 5: [defaults] } },
  {
    name: "g-load-failure-recovery",
    before: { 1: [securityOff], 4: ["fail load"], 5: [securityOff] },
  },
  { name: "h1-toggle-after-compaction", before: { 4: ["compact", apiOff] } },
  { name: "h2-compaction-then-toggle-mid-epoch", before: { 4: ["compact"], 5: [apiOff] } },
  { name: "j-model-switch-then-toggle", before: { 3: ["switch model"], 4: [apiOff] } },
  early,
  { name: "l-toggle-off-then-on-between-prompts", before: { 4: [researchOff, defaults] } },
];

const establishedOrder = [
  "a-steady",
  "b-global-skill-off",
  "c-project-skill-on",
  "d-instruction-off",
  "e-batch-toggles",
  "f-toggle-and-back",
  "g-load-failure-recovery",
  "h1-toggle-after-compaction",
  "h2-compaction-then-toggle-mid-epoch",
  "j-model-switch-then-toggle",
  "k-toggle-before-first-prompt",
  "l-toggle-off-then-on-between-prompts",
];

async function runScenario(w: Workspace, fixture: Fixture, sdk: ScriptedSdk, scenario: Scenario) {
  let compaction: string | null = null;
  const prompts = [
    "Prompt 1: Get oriented.",
    "Prompt 2: Read the README.",
    "Ordinary prompt 3.",
    "Ordinary prompt 4.",
    "Ordinary prompt 5.",
    "Ordinary prompt 6.",
  ];
  for (const [index, prompt] of prompts.entries()) {
    for (const step of scenario.before?.[index + 1] ?? []) {
      if (step === "compact") {
        compaction = await compact(sdk);
      } else if (step === "switch model") {
        await switchModel(sdk);
      } else if (step === "fail load") {
        writeFile(statePath(w), "{");
      } else {
        fixture.save(
          Object.fromEntries(step.map(([resource, value]) => [fixture.paths[resource], value])),
        );
      }
    }
    await sdk.session.prompt(prompt);
  }
  return compaction;
}

async function observe(scenario: Scenario): Promise<ScenarioReport> {
  using w = workspace();
  const fixture = benchmarkFixture(w);
  await using sdk = await sdkWithRead(w, { compaction: { enabled: false, keepRecentTokens: 30 } });
  const compaction = await runScenario(w, fixture, sdk, scenario);
  return capture(sdk, scenario.name, compaction);
}

async function printBenchmark() {
  if (!benchmark) {
    return;
  }
  const reports: Array<ScenarioReport> = [];
  for (const scenario of scenarios) {
    reports.push(steadyReports.get(scenario.name) ?? (await observe(scenario)));
  }
  expect(reports.map(({ name }) => name)).toStrictEqual(establishedOrder);
  emitReport(reports, env.PI_SKILL_TOGGLE_BENCH_OUT);
}

function row(name: string, compaction: string | null, first: string, later: string) {
  return scenarioReport(
    name,
    [
      { midConvo: first, collapsed: first, claudeSdk: [first] },
      { midConvo: later, collapsed: later, claudeSdk: [later] },
    ],
    [],
    [],
    compaction,
  );
}

describe("Pi skills cache", () => {
  afterAll(printBenchmark);

  test("Pi saves non-display denials after the triggering prompt and repeats one only on a skills patch", async () => {
    using w = workspace();
    const { api, research, rules, save } = skillsFixture(w);
    let revise = false;
    await using sdk = await scriptedSdk(w, {
      tools: ["read", "orchestrator"],
      beforeSkills: [loadout((item) => updateDescription(revise, item))],
    });
    await sdk.session.prompt("Prompt 1: Start.");
    save({ [api.filePath]: "disabled" });
    await sdk.session.prompt("Prompt 2: Apply the change.");
    await sdk.session.prompt("Prompt 3: No change.");
    await sdk.session.prompt("Prompt 4: Still unchanged.");
    revise = true;
    await sdk.session.prompt("Prompt 5: Refresh research.");

    expect(sdk.errors).toStrictEqual([]);
    expect(sdk.requests.map(({ tools }) => tools)).toStrictEqual(
      Array.from({ length: 5 }, () => ["orchestrator"]),
    );
    const initial = systemOf(messagesAt(sdk, 0));
    expect(initial).toContain("<name>api-design</name>");
    expect(initial).toContain("<name>research</name>");
    expect(initial).toContain("Load a skill's file when the task matches its description.");
    expect(initial).not.toContain("Use the read tool to load a skill's file");
    const freshUsers = firstAndNewUsers(sdk);
    expect(freshUsers).toStrictEqual([
      ["Prompt 1: Start."],
      ["Prompt 2: Apply the change.", denial],
      ["Prompt 3: No change."],
      ["Prompt 4: Still unchanged."],
      ["Prompt 5: Refresh research.", denial],
    ]);
    const updates = sdk.requests.map(({ messages }) => patches(messages));
    expect(updates.map((rows) => rows.length)).toStrictEqual([0, 0, 0, 0, 1]);
    const sections = updates[4]?.[0]?.sections;
    expect(sectionNames(sections)).toStrictEqual(["skills"]);
    expect(sections?.skills).toContain("<description>Revised description</description>");
    const notes = savedNotes(sdk).map(({ customType, display, content, details }) => ({
      customType,
      display,
      content,
      details,
    }));
    const previewId: unknown = expect.stringMatching(/^[a-f0-9]{64}$/u);
    expect(notes).toStrictEqual([
      {
        customType: "skills",
        content: denial,
        display: false,
        details: {
          version: 1,
          visible: [research.filePath, rules],
          previewIds: { skill: previewId },
        },
      },
      {
        customType: "skills",
        content: denial,
        display: false,
        details: {
          version: 1,
          visible: [research.filePath, rules],
          previewIds: { skill: previewId },
        },
      },
    ]);
  });

  test.each([
    {
      scenario: steady,
      label: "with the native listing",
      initial: ["api-design", "db-migrations", "research", "security-audit"],
    },
    {
      scenario: early,
      label: "after disabling before the first turn",
      initial: ["db-migrations", "research", "security-audit"],
    },
  ])("real requests reuse prior prefixes $label", async ({ scenario, initial }) => {
    using w = workspace();
    const fixture = benchmarkFixture(w);
    await using sdk = await sdkWithRead(w);
    await runScenario(w, fixture, sdk, scenario);
    expect(sdk.errors).toStrictEqual([]);
    expect(sdk.requests).toHaveLength(7);
    expect(sdk.requests.map(({ messages }) => patches(messages))).toStrictEqual([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
    ]);
    expect(savedNotes(sdk)).toStrictEqual([]);
    const first = systemOf(messagesAt(sdk, 0));
    expect(
      [...first.matchAll(/<name>(?<name>[^<]+)<\/name>/gu)].map((match) => match.groups?.name),
    ).toStrictEqual(initial);
    expect(sdk.requests[2]?.messages.at(-1)).toMatchObject({
      role: "toolResult",
      toolName: "read",
      isError: false,
      content: [{ type: "text", text: "An ordinary README.\n" }],
    });
    const renderings = sdk.requests.map(({ messages }) => renderRequest(messages));
    for (const [index, previous] of renderings.slice(0, -1).entries()) {
      const current = renderings[index + 1];
      expect(current?.midConvo.startsWith(previous.midConvo)).toBe(true);
      expect(current?.collapsed.startsWith(previous.collapsed)).toBe(true);
      expect(previous.claudeSdk.at(-1)).toBe(continuation);
      expect(current?.claudeSdk.slice(0, previous.claudeSdk.length - 1)).toStrictEqual(
        previous.claudeSdk.slice(0, -1),
      );
      expect(current?.claudeSdk[previous.claudeSdk.length - 1]).not.toBe(continuation);
    }
    recordSteady(() => scenarioReport(scenario.name, renderings, messagesAt(sdk, -1), [], null));
  });

  test("the full benchmark keeps all established scenario names in report order", () => {
    expect(scenarios.map(({ name }) => name)).toStrictEqual(establishedOrder);
  });

  test("report counts JavaScript code units and matches only consecutive whole bridge blocks", () => {
    const report = scenarioReport(
      "b-fixture",
      [
        { midConvo: "🐈a", collapsed: "", claudeSdk: ["a", "zz", "!"] },
        { midConvo: "🐈b", collapsed: "x", claudeSdk: ["a", "zy", "!"] },
        { midConvo: "🐈bc", collapsed: "xy", claudeSdk: ["a", "zy", "x", "!"] },
      ],
      [
        systemMessage({}, { content: "Head is not a patch" }),
        systemMessage({}, { content: "Patch!" }),
      ],
      ["A", "🐈"],
      "ok",
    );
    expect(report).toStrictEqual({
      name: "b-fixture",
      requests: 3,
      systemPatches: 1,
      patchChars: 6,
      noteMessages: 2,
      noteChars: 3,
      compaction: "ok",
      renderings: {
        midConvo: {
          requests: 3,
          totalChars: 10,
          reusedChars: 5,
          unreusedChars: 5,
          reuseRatio: 5 / 7,
          perRequest: [
            { chars: 3, reused: 0, previousChars: 0 },
            { chars: 3, reused: 2, previousChars: 3 },
            { chars: 4, reused: 3, previousChars: 3 },
          ],
        },
        collapsed: {
          requests: 3,
          totalChars: 3,
          reusedChars: 1,
          unreusedChars: 2,
          reuseRatio: 1 / 3,
          perRequest: [
            { chars: 0, reused: 0, previousChars: 0 },
            { chars: 1, reused: 0, previousChars: 0 },
            { chars: 2, reused: 1, previousChars: 1 },
          ],
        },
        claudeSdk: {
          requests: 3,
          totalChars: 13,
          reusedChars: 4,
          unreusedChars: 9,
          reuseRatio: 4 / 9,
          perRequest: [
            { chars: 4, reused: 0, previousChars: 0 },
            { chars: 4, reused: 1, previousChars: 4, previousBlocks: 3, reusedBlocks: 1 },
            { chars: 5, reused: 3, previousChars: 4, previousBlocks: 3, reusedBlocks: 2 },
          ],
        },
      },
    });
    expect(measure(["only request"]).reuseRatio).toBe(1);
    expect(measure([]).reuseRatio).toBe(1);
  });

  test("collapsed rendering folds a system patch into the head while mid-conversation rendering keeps its position", () => {
    const { midConvo, collapsed } = renderRequest([
      systemMessage({ skills: "Old", model: "Stable" }, { content: "Base" }),
      userMessage("First"),
      systemMessage({ skills: "New" }),
      userMessage("Second"),
    ]);
    expect(midConvo).toBe(
      [
        String.raw`{"role":"system","content":"Base\n\nOld\n\nStable","timestamp":0,"sections":{"skills":"Old","model":"Stable"}}`,
        '{"role":"user","content":"First","timestamp":0}',
        String.raw`{"role":"system","content":"Updated system prompt section \"skills\":\n\nNew","timestamp":0,"sections":{"skills":"New"}}`,
        '{"role":"user","content":"Second","timestamp":0}',
        "",
      ].join("\n"),
    );
    expect(collapsed).toBe(
      [
        String.raw`{"role":"system","content":"Base\n\nNew\n\nStable","sections":{"skills":"New","model":"Stable"},"timestamp":0}`,
        '{"role":"user","content":"First","timestamp":0}',
        '{"role":"user","content":"Second","timestamp":0}',
        "",
      ].join("\n"),
    );
  });

  test("report writes ordered TSV and optional newline-terminated JSON with unweighted toggle means", () => {
    using w = workspace();
    const reports = [
      row("a-steady", null, "AA", "AAB"),
      scenarioReport(
        "b-first",
        [
          { midConvo: "abcdefgX", collapsed: "abcdefghX", claudeSdk: ["abcdefghi", "X"] },
          {
            midConvo: "abcdefgYYYYYYY",
            collapsed: "abcdefghYYYYYYY",
            claudeSdk: ["abcdefghi", "YYYYYYY"],
          },
        ],
        [
          systemMessage({}),
          ...["One", "Two!", "Four"].map((content) => systemMessage({}, { content })),
        ],
        ["One", "Two", "Tri", "Four"],
        "ok",
      ),
      row("c-second", "too short", "X", "YYYY"),
      row("k-toggle-before-first-prompt", null, "Z", "Z"),
    ];
    const output = join(w.cwd, "report.json");
    const printed: Array<string> = [];
    for (const destination of [undefined, "", output]) {
      emitReport(reports, destination, (chunk) => printed.push(chunk));
    }
    const expected = [
      "scenario\trendering\treq\tchars\treused\tunreused\treuse\tpatches\tpatchChars\tnotes\tnoteChars\tcompaction",
      "a-steady\tmidConvo\t2\t5\t2\t3\t66.7%\t0\t0\t0\t0\t-",
      "a-steady\tcollapsed\t2\t5\t2\t3\t66.7%\t0\t0\t0\t0\t-",
      "a-steady\tclaudeSdk\t2\t5\t0\t5\t0.0%\t0\t0\t0\t0\t-",
      "b-first\tmidConvo\t2\t22\t7\t15\t50.0%\t3\t11\t4\t13\tok",
      "b-first\tcollapsed\t2\t24\t8\t16\t53.3%\t3\t11\t4\t13\tok",
      "b-first\tclaudeSdk\t2\t26\t9\t17\t56.3%\t3\t11\t4\t13\tok",
      "c-second\tmidConvo\t2\t5\t0\t5\t0.0%\t0\t0\t0\t0\ttoo short",
      "c-second\tcollapsed\t2\t5\t0\t5\t0.0%\t0\t0\t0\t0\ttoo short",
      "c-second\tclaudeSdk\t2\t5\t0\t5\t0.0%\t0\t0\t0\t0\ttoo short",
      "k-toggle-before-first-prompt\tmidConvo\t2\t2\t1\t1\t100.0%\t0\t0\t0\t0\t-",
      "k-toggle-before-first-prompt\tcollapsed\t2\t2\t1\t1\t100.0%\t0\t0\t0\t0\t-",
      "k-toggle-before-first-prompt\tclaudeSdk\t2\t2\t1\t1\t100.0%\t0\t0\t0\t0\t-",
      "mean-toggle\tmidConvo\t25.0%",
      "mean-toggle\tcollapsed\t26.7%",
      "mean-toggle\tclaudeSdk\t28.1%",
      "",
    ].join("\n");
    expect(printed).toStrictEqual([expected, expected, expected]);
    expect(readFileSync(output, "utf8")).toBe(
      `${JSON.stringify({ reports, summary: { toggleMeanReuse: { midConvo: 0.25, collapsed: 4 / 15, claudeSdk: 9 / 32 } } }, null, 2)}\n`,
    );
  });
});
