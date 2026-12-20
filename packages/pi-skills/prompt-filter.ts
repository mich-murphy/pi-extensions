import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions, Skill, SourceInfo } from "@earendil-works/pi-coding-agent";
import { hasSkillReader, RESOURCE_SECTIONS, skillReader } from "./prompt-view";
import type { PromptResource } from "./prompt-view";
import { resourcePathId } from "./resource-path";
import type { ResourcePath } from "./resource-path";

export type PromptSection = "instructions" | "skills";

export type HideResourcesResult =
  | { readonly _tag: "options-filtered" }
  | {
      readonly _tag: "prompt-filtered";
      readonly systemPrompt: string;
      readonly unmatched: ReadonlyArray<PromptSection>;
    };

export type PromptFilterEvent = {
  readonly systemPrompt: string;
  readonly systemPromptOptions: BuildSystemPromptOptions;
};

export function hideResources(
  event: PromptFilterEvent,
  isHidden: (path: string) => boolean,
): HideResourcesResult {
  const options = event.systemPromptOptions;
  const contextFiles = options.contextFiles ?? [];
  const skills = options.skills ?? [];
  const shownContextFiles = contextFiles.filter((file) => !isHidden(file.path));
  const shownSkills = skills.filter((skill) => !isHidden(skill.filePath));

  if ("sections" in options) {
    options.contextFiles = shownContextFiles;
    options.skills = shownSkills;

    return { _tag: "options-filtered" };
  }

  const tools = options.selectedTools ?? ["read"];

  const replacements: ReadonlyArray<readonly [PromptSection, string, string]> = [
    ["instructions", renderContext(contextFiles), renderContext(shownContextFiles)],
    ["skills", renderSkills(skills, tools), renderSkills(shownSkills, tools)],
  ];

  let { systemPrompt } = event;
  const unmatched: Array<PromptSection> = [];

  for (const [section, original, replacement] of replacements) {
    if (original === replacement) {
      continue;
    }

    const index = systemPrompt.lastIndexOf(original);

    if (index === -1) {
      unmatched.push(section);
      continue;
    }

    systemPrompt = `${systemPrompt.slice(0, index)}${replacement}${systemPrompt.slice(index + original.length)}`;
  }

  return { _tag: "prompt-filtered", systemPrompt, unmatched };
}

type ContextFile = Readonly<NonNullable<BuildSystemPromptOptions["contextFiles"]>[number]>;

type PromptSkill = Readonly<Omit<Skill, "sourceInfo">> & {
  readonly sourceInfo: Readonly<SourceInfo>;
};

function renderContext(contextFiles: ReadonlyArray<ContextFile>): string {
  if (contextFiles.length === 0) {
    return "";
  }

  return `\n\n<project_context>\n\n${projectContext(contextFiles)}\n\n</project_context>\n`;
}

function projectContext(files: ReadonlyArray<ContextFile>): string {
  return files.length === 0
    ? ""
    : [
        "Project-specific instructions and guidelines:",
        ...files.map(
          ({ path, content }) =>
            `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
        ),
      ].join("\n\n");
}

function renderSkills(skills: ReadonlyArray<PromptSkill>, tools: ReadonlyArray<string>): string {
  const reader = (["read", "bash"] as const).find((tool) => tools.includes(tool));

  if (!reader) {
    return "";
  }

  return formatSkillsForPrompt([...skills], reader);
}

export function resourceSection(
  options: BuildSystemPromptOptions,
  hidden: ReadonlySet<ResourcePath>,
  kind: PromptResource["kind"],
): string | null {
  const key = RESOURCE_SECTIONS[kind];
  const authored = options.sections?.[key];
  const content =
    authored !== undefined && authored !== "" ? authored : nativeSection(options, hidden, kind);
  return content === "" ? null : `<${key}>\n${content}\n</${key}>`;
}

function nativeSection(
  options: BuildSystemPromptOptions,
  hidden: ReadonlySet<ResourcePath>,
  kind: PromptResource["kind"],
): string {
  const shown = (path: string) => !hidden.has(resourcePathId(path, options.cwd));
  if (kind === "instruction") {
    return projectContext((options.contextFiles ?? []).filter(({ path }) => shown(path)));
  }

  return hasSkillReader(options)
    ? formatSkillsForPrompt(
        (options.skills ?? []).filter(({ filePath }) => shown(filePath)),
        skillReader(options),
      ).trim()
    : "";
}
