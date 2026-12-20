import { hash } from "node:crypto";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions, Skill, SourceInfo } from "@earendil-works/pi-coding-agent";
import { RESOURCE_SECTIONS, selectedReaders } from "./prompt-view";
import type { PromptResource, SkillReader } from "./prompt-view";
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
  const [reader] = selectedReaders(tools);

  if (!reader) {
    return "";
  }

  return formatSkillsForPrompt([...skills], reader);
}

export function sectionPreview(
  options: BuildSystemPromptOptions,
  hidden: ReadonlySet<ResourcePath>,
  kind: PromptResource["kind"],
  previous: string | null,
  previousId: string | undefined,
) {
  const key = RESOURCE_SECTIONS[kind];
  const wrap = (body: string) => (body === "" ? null : `<${key}>\n${body}\n</${key}>`);
  const check = (body: string, readers: ReadonlyArray<string> = []) => {
    const id = hash("sha256", JSON.stringify([readers, body]));
    return { kind, id, changed: previousId !== id && previous !== wrap(body) };
  };
  const authored = options.sections?.[key];
  if (authored !== undefined && authored !== "") {
    return check(authored);
  }

  const shown = (path: string) => !hidden.has(resourcePathId(path, options.cwd));
  if (kind === "instruction") {
    return check(projectContext((options.contextFiles ?? []).filter(({ path }) => shown(path))));
  }
  const selected = selectedReaders(options.selectedTools);
  const [first, ...rest] = selected;
  if (first === undefined) {
    return check("");
  }

  const skills = (options.skills ?? []).filter(({ filePath }) => shown(filePath));
  const render = (reader: SkillReader) => formatSkillsForPrompt(skills, reader).trim();
  const body = render(first);
  if (!body) {
    return check("");
  }
  const primary = check(body, selected);
  const alternates: Array<SkillReader> = [...rest, "indirect"];
  return {
    ...primary,
    changed: primary.changed && !alternates.some((reader) => wrap(render(reader)) === previous),
  };
}
