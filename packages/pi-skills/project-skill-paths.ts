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

function mirrorDirectories(directory: string): ReadonlyArray<string> {
  return [join(directory, ".claude", "skills"), join(directory, ".codex", "skills")];
}

function supplementalSkillDirectories(cwd: string): ReadonlyArray<string> {
  return [
    ...mirrorDirectories(cwd),
    ...ancestorsThroughGitRoot(cwd).flatMap((directory) => [
      join(directory, CONFIG_DIR_NAME, "skills"),
      ...mirrorDirectories(directory),
    ]),
  ];
}

async function reservedNativeSkillNames(
  cwd: string,
  agentDir: string,
): Promise<ReadonlySet<string>> {
  const settingsManager = SettingsManager.create(cwd, agentDir);
  await settingsManager.reload();
  const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });
  const resolved = await packageManager.resolve(async () => "skip");

  const byEnabled = Map.groupBy(resolved.skills, (resource) => resource.enabled);
  return new Set(
    [...byEnabled.values()].flatMap((skills) =>
      loadSkills({
        cwd,
        agentDir,
        skillPaths: skills.map(({ path }) => path),
        includeDefaults: false,
      }).skills.map(({ name }) => name),
    ),
  );
}

function validSupplementalPaths(dir: string): ReadonlyArray<string> {
  const { diagnostics, skills } = loadSkillsFromDir({ dir, source: dir });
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

  const nativeNames = new Set([...reservations, ...loadedNativeNames]);

  return result.skills
    .filter((skill) => !nativeNames.has(skill.name))
    .map((skill) => skill.filePath);
}

function ancestorsThroughGitRoot(cwd: string): ReadonlyArray<string> {
  const directories: Array<string> = [];

  for (let directory = cwd; !existsSync(join(directory, ".git"));) {
    const parent = dirname(directory);

    if (parent === directory) {
      return [];
    }

    directories.push(parent);
    directory = parent;
  }

  return directories;
}
