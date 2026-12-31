import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { env } from "node:process";
import type { BuildSystemPromptOptions, Skill } from "@earendil-works/pi-coding-agent";
import { skill } from "./inputs.ts";
import type { SkillFields } from "./inputs.ts";

export type Environment = Readonly<Record<string, string | undefined>>;

function setEnvironment(key: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(env, key);
  } else {
    env[key] = value;
  }
}

export function patchEnvironment(values: Environment): Disposable {
  const previous = Object.entries(values).map(([key]) => [key, env[key]] as const);

  for (const [key, value] of Object.entries(values)) {
    setEnvironment(key, value);
  }
  return {
    [Symbol.dispose]: () => {
      for (const [key, value] of previous) {
        setEnvironment(key, value);
      }
    },
  };
}

export type Workspace = Disposable & {
  readonly root: string;
  readonly home: string;
  readonly agentDir: string;
  readonly cwd: string;
};

export function workspace(): Workspace {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "pi-skills-test-"));
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const cwd = join(root, "project");
  try {
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd);
    const restore = patchEnvironment({
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      PI_CODING_AGENT_DIR: agentDir,
      PI_SKILLS_CACHE_DEBUG: undefined,
      PI_SKILL_TOGGLE_CACHE_DEBUG: undefined,
    });
    return {
      root,
      home,
      agentDir,
      cwd,
      [Symbol.dispose]: () => {
        try {
          restore[Symbol.dispose]();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

export function writeFile(path: string, content: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export function mainCheckout(root: string): string {
  const gitDir = join(root, ".git");
  mkdirSync(gitDir, { recursive: true });
  return gitDir;
}

export function separateGitDir(root: string, gitDir: string): string {
  mkdirSync(gitDir, { recursive: true });
  writeFile(join(root, ".git"), `gitdir: ${relative(root, gitDir)}\n`);
  return gitDir;
}

export function linkedWorktree(root: string, commonDir: string, name = basename(root)): string {
  const gitDir = separateGitDir(root, join(commonDir, "worktrees", name));
  writeFile(join(gitDir, "commondir"), "../..\n");
  return gitDir;
}

export type SkillFileFields = SkillFields & { body?: string };

export function writeSkill(
  filePath: string,
  { body = "Fixture skill body.\n", ...fields }: SkillFileFields = {},
): Skill {
  const item = skill(filePath, fields);
  writeFile(
    filePath,
    [
      "---",
      `name: ${JSON.stringify(item.name)}`,
      `description: ${JSON.stringify(item.description)}`,
      `disable-model-invocation: ${item.disableModelInvocation}`,
      "---",
      body,
    ].join("\n"),
  );
  return item;
}

export function writeInstruction(
  path: string,
  content = "# Fixture instruction body\n",
): NonNullable<BuildSystemPromptOptions["contextFiles"]>[number] {
  return { path: writeFile(path, content), content };
}
