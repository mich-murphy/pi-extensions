import { hash } from "node:crypto";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { RESOURCE_SECTIONS, selectedReaders, skillReader } from "./prompt-view";
import type { PromptResource, SkillReader } from "./prompt-view";
import { resourcePathId } from "./resource-path";
import type { ResourcePath } from "./resource-path";

export type PromptFilterEvent = {
  readonly systemPrompt: string;
  readonly systemPromptOptions: BuildSystemPromptOptions;
};

export function hideResources(
  options: BuildSystemPromptOptions,
  isHidden: (path: string) => boolean,
): void {
  options.contextFiles = (options.contextFiles ?? []).filter((file) => !isHidden(file.path));
  options.skills = (options.skills ?? []).filter((skill) => !isHidden(skill.filePath));
}

type ContextFile = Readonly<NonNullable<BuildSystemPromptOptions["contextFiles"]>[number]>;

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

  const shown = (path: string) => !hidden.has(resourcePathId(path, options.cwd));
  if (kind === "instruction") {
    return check(projectContext((options.contextFiles ?? []).filter(({ path }) => shown(path))));
  }
  const selected = selectedReaders(options.selectedTools);
  if (selected.length === 0) {
    return check("");
  }

  const skills = (options.skills ?? []).filter(({ filePath }) => shown(filePath));
  const render = (reader: SkillReader) => formatSkillsForPrompt(skills, reader).trim();
  const body = render(skillReader(options));
  if (!body) {
    return check("");
  }
  return check(body, selected);
}
