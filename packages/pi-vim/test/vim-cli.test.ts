import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest";
import { mkdtempSocketSync } from "../../../test-support/socket-temp-dir";
import { DRAFT } from "./fixtures/editor-handoff";

const repo = resolve(import.meta.dirname, "../../..");
const host = join(repo, "node_modules/@earendil-works/pi-coding-agent");
const hostManifest = readManifest(join(host, "package.json"));
const installedTmux = "/run/current-system/sw/bin/tmux";
const tmux = existsSync(installedTmux) ? installedTmux : "tmux";
const tmuxAvailable = spawnSync(tmux, ["-V"], { timeout: 2000 }).status === 0;

const command = [
  process.execPath,
  resolve(host, hostManifest.bin.pi),
  "--offline",
  "--no-session",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-tools",
  "--no-mcp",
  "--extension",
  resolve(import.meta.dirname, "fixtures/editor-handoff.ts"),
];

function isolatedEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    TMPDIR: join(root, "tmp"),
    TERM: "xterm-256color",
    SHELL: "/bin/sh",
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
  };
}

type RunTmux = (...args: ReadonlyArray<string>) => string;

async function waitForScreen(run: RunTmux, ready: (screen: string) => boolean): Promise<string> {
  const deadline = Date.now() + 4000;
  let screen = "";
  while (Date.now() < deadline) {
    screen = run("capture-pane", "-p", "-t", "vim:0.0");
    if (ready(screen)) {
      return screen;
    }
    await delay(30);
  }
  throw new Error(`Vim editor did not settle before the deadline:\n${screen}`);
}

async function assertHandoffPhase(
  run: RunTmux,
  root: string,
  phase: string,
  shortcut: string,
  vim: boolean,
): Promise<void> {
  const file = join(root, `${phase}.json`);
  run("send-keys", "-t", "vim:0.0", shortcut);
  const screen = await waitForScreen(run, () => existsSync(file));
  expect(readFileSync(file, "utf8"), `${phase} editor draft and factory`).toBe(
    JSON.stringify({ text: DRAFT, vimActive: vim }),
  );
  const ready = (frame: string): boolean =>
    frame.includes("VIM_DRAFT") && frame.includes("next") && frame.includes(" INSERT") === vim;
  if (!ready(screen)) {
    await waitForScreen(run, ready);
  }
}

function start(run: RunTmux, root: string): void {
  for (const part of ["home", "agent", "sessions", "tmp"]) {
    mkdirSync(join(root, part));
  }
  writeFileSync(
    join(root, "agent", "settings.json"),
    JSON.stringify({
      tuiMode: "fullscreen",
      quietStartup: true,
      enableInstallTelemetry: false,
      defaultProjectTrust: "never",
    }),
  );
  run(
    "-f",
    "/dev/null",
    "new-session",
    "-d",
    "-s",
    "vim",
    "-x",
    "90",
    "-y",
    "28",
    "-c",
    root,
    ...command,
  );
}

describe("pinned Pi terminal", () => {
  test("preserves an unsubmitted draft when restoring Pi's default editor", async (context) => {
    context.skip(!tmuxAvailable, "tmux is required to run the isolated Vim editor handoff");
    const root = mkdtempSocketSync("pi-vim-");
    const env = isolatedEnv(root);
    const location = ["-S", join(root, "tmux.sock")];
    const run: RunTmux = (...args) =>
      execFileSync(tmux, [...location, ...args], {
        env,
        cwd: root,
        timeout: 2000,
        encoding: "utf8",
      });
    try {
      start(run, root);
      await waitForScreen(run, (screen) => screen.includes(" INSERT"));
      await assertHandoffPhase(run, root, "before", "F6", true);
      await assertHandoffPhase(run, root, "off", "F7", false);
      await assertHandoffPhase(run, root, "on", "F8", true);
    } finally {
      spawnSync(tmux, [...location, "kill-server"], { env, timeout: 2000 });
      rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
    }
  }, 24_000);
});
