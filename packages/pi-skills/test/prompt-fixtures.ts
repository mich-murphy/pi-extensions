import { expect } from "vitest";
import { planPrompt, promptSnapshot } from "../prompt-epoch.ts";
import type { ProjectedEntry, PromptPlanInput, TranscriptMessage } from "../prompt-epoch.ts";
import type { PromptResource } from "../prompt-view.ts";
import { resourcePathId } from "../resource-path.ts";
import type { ToggleNote } from "../toggle-note.ts";
import {
  assistantMessage,
  customMessage,
  promptOptions,
  skill,
  systemMessage,
} from "./support/inputs.ts";

export const cwd = "/work";
export const alphaPath = "/s/a & <b>/SKILL.md";
export const betaPath = "/s/b/SKILL.md";
export const rulesPath = "/work/AGENTS.md";
export const alphaSkill = skill(alphaPath, { name: "alpha", description: `Alpha's "skill"` });
export const betaSkill = skill(betaPath, { name: "beta", description: "Beta" });
export const rulesFile = { path: rulesPath, content: "Be careful" };
export const options = promptOptions(cwd, {
  skills: [alphaSkill, betaSkill],
  contextFiles: [rulesFile],
});

export function ids(...paths: ReadonlyArray<string>) {
  return new Set(paths.map((path) => resourcePathId(path, cwd)));
}

export function row(
  kind: PromptResource["kind"],
  path: string,
  name: string,
  body: string,
): PromptResource {
  return { id: resourcePathId(path, cwd), kind, path, name, body };
}

export const alpha = row("skill", alphaPath, "alpha", `Alpha's "skill"`);
export const beta = row("skill", betaPath, "beta", "Beta");
export const rules = row("instruction", rulesPath, rulesPath, "Be careful");
export const resources = [rules, alpha, beta];

export const readHint =
  "Use the read tool to load a skill's file when the task matches its description.";
export const bashHint = "Use bash to load a skill's file when the task matches its description.";
export const indirectHint = "Load a skill's file when the task matches its description.";
export const alphaXml = `  <skill>
    <name>alpha</name>
    <description>Alpha&apos;s &quot;skill&quot;</description>
    <location>/s/a &amp; &lt;b&gt;/SKILL.md</location>
  </skill>`;
export const betaXml = `  <skill>
    <name>beta</name>
    <description>Beta</description>
    <location>/s/b/SKILL.md</location>
  </skill>`;
export const rulesXml = `<project_instructions path="/work/AGENTS.md">
Be careful
</project_instructions>`;

export function catalog(hint: string, ...xml: ReadonlyArray<string>) {
  return `The following skills provide specialized instructions for specific tasks.
${hint}
Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.

<available_skills>
${xml.join("\n")}
</available_skills>`;
}

export function catalogSection(hint: string, ...xml: ReadonlyArray<string>) {
  return `<skills>\n${catalog(hint, ...xml)}\n</skills>`;
}

export function contextSection(...xml: ReadonlyArray<string>) {
  return `<project_context>\nProject-specific instructions and guidelines:\n\n${xml.join("\n\n")}\n</project_context>`;
}

export const nativeAlpha = catalogSection(readHint, alphaXml);
export const nativeBeta = catalogSection(readHint, betaXml);
export const nativeBoth = catalogSection(readHint, alphaXml, betaXml);
export const nativeRules = contextSection(rulesXml);
export const head = systemMessage({ skills: nativeAlpha, project_context: nativeRules });
export const fullHead = systemMessage({ skills: nativeBoth, project_context: nativeRules });
export const header =
  "This note supersedes earlier /skills notes and overrides the skills and project instructions listed in the system prompt.";
export const revert =
  "This note supersedes earlier /skills notes.\nThe system prompt's skills and project instructions apply as listed.";
export const denyAlpha =
  "Disabled skills (do not load unless the user invokes /skill:<name>): alpha";
export const denyRules = "Disabled instructions (disregard): /work/AGENTS.md";
export const noChanges = { enabled: [], disabled: [] };
export const answer = assistantMessage({ provider: "p", model: "m" });

export function entry(sourceEntry: {
  type: string;
  message?: TranscriptMessage;
  provider?: string;
  modelId?: string | number;
}): ProjectedEntry {
  return { sourceEntry };
}

export function select(provider: string, modelId: string) {
  return entry({ type: "model_change", provider, modelId });
}

export const answered = entry({ type: "message", message: answer });
export const switched = [answered, select("q", "m")];

function previewMatcher(): object {
  const matcher: unknown = expect.stringMatching(/^[a-f0-9]{64}$/u);
  if (typeof matcher !== "object" || matcher === null) {
    throw new Error("Expected Vitest to provide a preview matcher");
  }
  return matcher;
}

export const preview = previewMatcher();

export function note(
  content: string,
  visible: ReadonlyArray<string>,
  previewIds?: { skill?: object; instruction?: object },
) {
  return {
    customType: "skills",
    display: false,
    content,
    details: { version: 1, visible, ...(previewIds === undefined ? null : { previewIds }) },
  };
}

export function recorded(value: ToggleNote | undefined) {
  if (value === undefined) {
    throw new Error("Expected a /skills note to record");
  }
  return customMessage(value.customType, value.details, value.content);
}

export function plan(
  messages: ReadonlyArray<TranscriptMessage>,
  desiredHidden: PromptPlanInput["desiredHidden"],
  {
    entries = [],
    rows = resources,
    opts = options,
    refreshSkills = false,
  }: {
    entries?: ReadonlyArray<ProjectedEntry>;
    rows?: ReadonlyArray<PromptResource>;
    opts?: PromptPlanInput["options"];
    refreshSkills?: boolean;
  } = {},
) {
  return planPrompt({
    ...promptSnapshot({ entries, messages }, rows),
    desiredHidden,
    resources: rows,
    options: opts,
    refreshSkills,
  });
}
