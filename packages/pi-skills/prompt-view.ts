import type { Api, Model } from "@earendil-works/pi-ai";
import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { resourcePathId } from "./resource-path";
import type { ResourcePath } from "./resource-path";
import type { ToggleResource } from "./resources";

export type PromptResource = {
  readonly id: ResourcePath;
  readonly kind: ToggleResource["kind"];
  readonly path: string;
  readonly name: string;
  readonly body: string;
};

export type SkillReader = "read" | "bash" | "indirect";

const READERS = ["read", "bash"] as const;

export function canRefreshSkills(
  model: Pick<Model<Api>, "provider" | "compat"> | undefined,
  options: BuildSystemPromptOptions,
): boolean {
  return (
    model?.provider === "openai" &&
    model.compat !== undefined &&
    "supportsMidConvoSystemMessages" in model.compat &&
    model.compat.supportsMidConvoSystemMessages === true &&
    READERS.some((tool) => (options.selectedTools ?? READERS).includes(tool))
  );
}

export function selectedReaders(selected: ReadonlyArray<string> = READERS) {
  return READERS.filter((tool) => selected.includes(tool));
}

export function skillReader(
  options: Pick<BuildSystemPromptOptions, "selectedTools" | "hiddenTools">,
): SkillReader {
  return (
    selectedReaders(options.selectedTools).find(
      (tool) => options.hiddenTools?.includes(tool) !== true,
    ) ?? "indirect"
  );
}

export const RESOURCE_SECTIONS = {
  instruction: "project_context",
  skill: "skills",
} as const satisfies Record<ToggleResource["kind"], string>;

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function promptResources(
  options: BuildSystemPromptOptions,
  resources: ReadonlyArray<Pick<ToggleResource, "id" | "editability">>,
): ReadonlyArray<PromptResource> {
  const editable = new Set<ResourcePath>();
  for (const { id, editability } of resources) {
    if (editability === "editable") {
      editable.add(id);
    }
  }

  const entries: ReadonlyArray<PromptResource> = [
    ...(options.contextFiles ?? []).map<PromptResource>((file) => ({
      id: resourcePathId(file.path, options.cwd),
      kind: "instruction",
      path: file.path,
      name: file.path,
      body: file.content,
    })),
    ...(options.skills ?? []).map<PromptResource>((skill) => ({
      id: resourcePathId(skill.filePath, options.cwd),
      kind: "skill",
      path: skill.filePath,
      name: skill.name,
      body: skill.description,
    })),
  ];

  const unique = new Map<ResourcePath, PromptResource>();

  for (const entry of entries) {
    if (editable.has(entry.id) && !unique.has(entry.id)) {
      unique.set(entry.id, entry);
    }
  }

  return [...unique.values()];
}

function sectionRenders(content: string, resource: Pick<PromptResource, "kind" | "path">): boolean {
  return content.includes(
    resource.kind === "skill"
      ? `<location>${escapeXml(resource.path)}</location>`
      : `<project_instructions path="${resource.path}">`,
  );
}

export function isInPrompt(
  sections: Readonly<Record<string, string | null>>,
  resource: Pick<PromptResource, "kind" | "path">,
): boolean {
  const content = sections[RESOURCE_SECTIONS[resource.kind]];
  return typeof content === "string" && sectionRenders(content, resource);
}
