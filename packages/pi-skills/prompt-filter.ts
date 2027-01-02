import type { BuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";

export function hideResources(
  options: BuildSystemPromptOptions,
  isHidden: (path: string) => boolean,
): void {
  options.contextFiles = (options.contextFiles ?? []).filter((file) => !isHidden(file.path));
  options.skills = (options.skills ?? []).filter((skill) => !isHidden(skill.filePath));
}
