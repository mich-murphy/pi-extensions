import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONFIG_DIR_NAME,
  DefaultPackageManager,
  getAgentDir,
  loadSkills,
  loadSkillsFromDir,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

function supplementalSkillDirectories(cwd: string): ReadonlyArray<string> {
  return directoriesThroughGitRoot(cwd).flatMap((directory) => [
    ...(directory === cwd ? [] : [join(directory, CONFIG_DIR_NAME, "skills")]),
    join(directory, ".claude", "skills"),
    join(directory, ".codex", "skills"),
  ]);
}

type NativeSkillReservations = {
  readonly collisionWinnerNames: ReadonlySet<string>;
  readonly excludedSkillNames: ReadonlySet<string>;
};

function skillNamesAtPaths(
  cwd: string,
  agentDir: string,
  skillPaths: Array<string>,
): ReadonlySet<string> {
  return new Set(
    loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false }).skills.map(
      (skill) => skill.name,
    ),
  );
}

async function reservedNativeSkillNames(
  cwd: string,
  agentDir: string,
): Promise<NativeSkillReservations> {
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  await settingsManager.reload();
  const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolved = await packageManager.resolve(async () => "skip");

  return {
    collisionWinnerNames: skillNamesAtPaths(
      cwd,
      agentDir,
      resolved.skills.filter((resource) => resource.enabled).map((resource) => resource.path),
    ),
    excludedSkillNames: skillNamesAtPaths(
      cwd,
      agentDir,
      resolved.skills.filter((resource) => !resource.enabled).map((resource) => resource.path),
    ),
  };
}

function validSupplementalPaths(dir: string): ReadonlyArray<string> {
  const { diagnostics, skills } = loadSkillsFromDir({ dir, source: "path" });
  const invalidPaths = new Set(diagnostics.map((diagnostic) => diagnostic.path));

  return skills.filter((skill) => !invalidPaths.has(skill.filePath)).map((skill) => skill.filePath);
}

export async function discoverProjectSkillPaths(
  cwd: string,
  agentDir = getAgentDir(),
  loadedNativeNames: ReadonlySet<string> = new Set(),
): Promise<ReadonlyArray<string>> {
  const roots = supplementalSkillDirectories(cwd).filter((path) => existsSync(path));

  if (roots.length === 0) {
    return [];
  }

  const result = loadSkills({
    cwd,
    agentDir,
    skillPaths: roots.flatMap((dir) => validSupplementalPaths(dir)),
    includeDefaults: false,
  });

  const reservations = await reservedNativeSkillNames(cwd, agentDir);

  const nativeNames = new Set([
    ...reservations.collisionWinnerNames,
    ...reservations.excludedSkillNames,
    ...loadedNativeNames,
  ]);

  return result.skills
    .filter((skill) => !nativeNames.has(skill.name))
    .map((skill) => skill.filePath);
}

function directoriesThroughGitRoot(cwd: string): ReadonlyArray<string> {
  const directories: Array<string> = [];

  for (let directory = cwd; ; directory = dirname(directory)) {
    directories.push(directory);

    if (existsSync(join(directory, ".git"))) {
      return directories;
    }

    if (dirname(directory) === directory) {
      return [cwd];
    }
  }
}
