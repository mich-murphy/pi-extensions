import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { mkdtempSocket } from "../../../../test-support/socket-temp-dir";

export type Workspace = {
  readonly root: string;
  readonly home: string;
  readonly agentDir: string;
  readonly cwd: string;
};

function setEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
}

export function assertInWorkspace({ home, agentDir }: Workspace): void {
  if (
    process.env.HOME !== home ||
    process.env.PI_CODING_AGENT_DIR !== agentDir ||
    process.env.PI_OFFLINE !== "1"
  ) {
    throw new Error("test setup: run this fixture within its workspace scope");
  }
}

export async function withWorkspace<T>(
  run: (workspace: Workspace) => Promise<T>,
  env: Readonly<NodeJS.ProcessEnv> = {},
): Promise<T> {
  const root = await mkdtempSocket("pi-claude-support-");
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const saved = { ...process.env };
  try {
    await Promise.all([mkdir(home), mkdir(agentDir), mkdir(cwd)]);
    for (const key of Object.keys(process.env)) {
      if (/^(?:PI_|CLAUDE_|ANTHROPIC_|XDG_)/u.test(key)) {
        setEnv(key, undefined);
      }
    }
    for (const [key, value] of Object.entries({
      PI_CLAUDE_PATH: join(root, "no-claude"),
      ...env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CLAUDE_CODE_TMPDIR: root,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    })) {
      setEnv(key, value);
    }
    return await run({ root, home, agentDir, cwd });
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!Object.hasOwn(saved, key)) {
        setEnv(key, undefined);
      }
    }
    for (const [key, value] of Object.entries(saved)) {
      setEnv(key, value);
    }
    await rm(root, { recursive: true, force: true });
  }
}
