import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionHeader, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { readManifest } from "../../../../test-support/pi-manifest.ts";
import { mkdtempSocketSync } from "../../../../test-support/socket-temp-dir.ts";

const repo = resolve(import.meta.dirname, "../../../..");
const host = resolve(process.argv[2] ?? join(repo, "node_modules/@earendil-works/pi-coding-agent"));
const manifest = readManifest(join(host, "package.json"));
const { bin } = manifest;
const root = mkdtempSocketSync("pi-scrollback-native-");
const socket = join(root, "tmux.sock");
const tmuxBin = process.argv[3] ?? "tmux";
const rawPath = join(root, "pane-output.log");
const baselineRawPath = join(root, "baseline-output.log");
const ttyBefore = join(root, "tty-before");
const ttyAfter = join(root, "tty-after");
const cookedSentinel = "PTY_COOKED_SENTINEL";
const shellReady = "PTY_RETURN_STATUS=";
const shellAck = "PTY_SHELL_READ=";

for (const part of ["home", "agent", "sessions", "cwd", "tmp"]) {
  mkdirSync(join(root, part));
}

const env = {
  PATH: process.env.PATH,
  HOME: join(root, "home"),
  PI_CODING_AGENT_DIR: join(root, "agent"),
  PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
  TMPDIR: join(root, "tmp"),
  NODE_DISABLE_COMPILE_CACHE: "1",
  TERM: "xterm-256color",
  SHELL: "/bin/sh",
  PI_OFFLINE: "1",
  PI_SKIP_VERSION_CHECK: "1",
  PI_TELEMETRY: "0",
  PI_TUI_WRITE_LOG: join(root, "terminal-writes.log"),
};

const settings = {
  theme: "dark",
  quietStartup: true,
  defaultProjectTrust: "never",
  enableInstallTelemetry: false,
  tuiMode: "fullscreen",
  fullscreenExitOutput: "resume-hint",
  fullscreenScrollbar: "hidden",
  cacheWarming: "off",
};

writeFileSync(join(root, "agent/settings.json"), JSON.stringify(settings));

writeFileSync(
  join(root, "agent/keybindings.json"),
  JSON.stringify({
    "tui.altScreen.lineUp": "f6",
    "tui.altScreen.lineDown": "f7",
    "tui.altScreen.top": "f8",
    "tui.altScreen.bottom": "f9",
  }),
);

const prompts = [
  "OLDER_CONTEXT alpha",
  `LATEST_CONTEXT 漢字 👩‍💻 é ${"narrow Unicode context ".repeat(7)}`,
];

const timestamp = 1_700_000_000_000;

const entries: Array<SessionHeader | SessionMessageEntry> = [
  {
    type: "session",
    version: 3,
    id: "scrollback-native",
    timestamp: new Date(timestamp).toISOString(),
    cwd: join(root, "cwd"),
  },
];

let parentId: string | null = null;

function message(
  value: Omit<UserMessage, "timestamp"> | Omit<AssistantMessage, "timestamp">,
): void {
  const id = String(entries.length).padStart(8, "0");
  entries.push({
    type: "message",
    id,
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message: { ...value, timestamp },
  });
  parentId = id;
}

for (const [turn, prompt] of prompts.entries()) {
  message({ role: "user", content: prompt });
  message({
    role: "assistant",
    content: [
      {
        type: "text",
        text: Array.from(
          { length: 85 },
          (_, line) =>
            `TURN_${turn + 1}_LINE_${String(line + 1).padStart(3, "0")} deterministic transcript`,
        ).join("\n"),
      },
    ],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    stopReason: "stop",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
}

const session = join(root, "sessions/fixture.jsonl");

writeFileSync(session, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

const quote = (value: string): string => `'${value.replaceAll("'", String.raw`'\''`)}'`;

const baseCommand = [
  process.execPath,
  resolve(host, bin.pi),
  "--offline",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-tools",
  "--no-mcp",
  "--session",
  session,
  "--tui-mode",
  "fullscreen",
];

const command = [...baseCommand, "--extension", join(repo, "packages/pi-scrollback/index.ts")];
const tmuxConfig = join(root, "tmux.conf");

writeFileSync(tmuxConfig, "set -g extended-keys on\nset -g extended-keys-format csi-u\n");

const actions: Array<Array<string>> = [];

function tmux(...args: Array<string>): string {
  actions.push(args);

  return execFileSync(tmuxBin, ["-S", socket, ...args], { env, encoding: "utf8", timeout: 10_000 });
}

function capture(name: string): string {
  const screen = tmux("capture-pane", "-p", "-t", "journey:0.0");
  writeFileSync(join(root, `${name}.txt`), screen);
  writeFileSync(join(root, `${name}.ansi`), tmux("capture-pane", "-p", "-e", "-t", "journey:0.0"));

  return screen;
}

const WAIT_DEADLINE_MS = 120_000;
const POLL_MS = 50;

async function eventually(name: string, check: (screen: string) => void): Promise<string> {
  const deadline = Date.now() + WAIT_DEADLINE_MS;

  for (;;) {
    const screen = capture(name);

    try {
      check(screen);

      return screen;
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }
    }

    await delay(POLL_MS);
  }
}

async function eventuallyMode(expected: string): Promise<void> {
  const deadline = Date.now() + WAIT_DEADLINE_MS;

  while (readMode() !== expected) {
    assert.ok(Date.now() < deadline, `settings never recorded tuiMode ${expected}`);
    await delay(POLL_MS);
  }
}

function key(value: string, repeat = 1): void {
  tmux("send-keys", "-t", "journey:0.0", "-N", String(repeat), value);
}

function text(value: string): void {
  tmux("send-keys", "-t", "journey:0.0", "-l", value);
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json));
const decodeMode = Schema.decodeUnknownSync(Schema.Struct({ tuiMode: Schema.String }));

function readMode(): string | undefined {
  const decoded = decodeJson(readFileSync(join(root, "agent/settings.json"), "utf8"));

  return Result.isSuccess(decoded) ? decodeMode(decoded.success).tuiMode : undefined;
}

const first = (screen: string): string => screen.split("\n")[0] ?? "";

const EDITOR_READY = /─{20,}\n *\n─{20,}\n[^\n]*\n[^\n]*\(auto\)/u;

const sticky = (screen: string, prompt: string): void => {
  assert.match(first(screen), new RegExp(`^❯ ${prompt}`, "u"));
};

const noSticky = (screen: string): void => {
  assert.doesNotMatch(first(screen), /^❯ /u);
};

function shellCommand(argv: Array<string>): string {
  return [
    "IFS= read -r start",
    `stty -g > ${quote(ttyBefore)}`,
    argv.map((value) => quote(value)).join(" "),
    "status=$?",
    `stty -g > ${quote(ttyAfter)}`,
    `printf '\\n${shellReady}%s\\n' "$status"`,
    "IFS= read -r cooked",
    `printf '${shellAck}%s\\n' "$cooked"`,
    "IFS= read -r stop",
  ].join("; ");
}

const rawOutput = (): string => readFileSync(rawPath, "utf8");
const escape = "\u001B";
const clearFirstRow = `${escape}[1;1H${escape}[2K`;
const syncBegin = `${escape}[?2026h`;
const syncEnd = `${escape}[?2026l`;
const nativeLinkReset = `${escape}]8;;\u0007`;
const sgr = new RegExp(`${escape}\\[[0-9;:]*m`, "gu");

function afterLastFrame(): number {
  const end = rawOutput().lastIndexOf(syncEnd);

  return end < 0 ? 0 : end + syncEnd.length;
}

function assertSynchronizedRow(raw: string, expected: string): void {
  const [prefix = "", ...frames] = raw.split(syncBegin);
  assert.ok(!prefix.includes(clearFirstRow), "first row written before synchronized output");
  const present = frames
    .flatMap((frame) => rowInFrame(frame))
    .map((line) => line.slice(0, -nativeLinkReset.length).replaceAll(sgr, "").replace(/ +$/u, ""));
  assert.ok(
    present.includes(expected.trimEnd()),
    "first-row update is missing, not synchronized, or contains unexpected bytes",
  );
}

function rowInFrame(frame: string): Array<string> {
  const finish = frame.indexOf(syncEnd);
  const start = frame.indexOf(clearFirstRow);
  if (finish < 0 || start < 0) {
    return [];
  }
  assert.ok(
    !frame.slice(finish + syncEnd.length).includes(clearFirstRow),
    "first row written after synchronized output",
  );
  const next = frame.indexOf(`${escape}[2;1H`, start + clearFirstRow.length);
  if (next < 0 || next > finish) {
    return [];
  }
  const row = frame.slice(start + clearFirstRow.length, next);

  return row.endsWith(nativeLinkReset) ? [row] : [];
}

function assertRestoredMode(raw: string, mode: number, restored: "h" | "l"): void {
  const prefix = `${escape}[?${mode}`;
  const changed = raw.lastIndexOf(prefix);
  assert.ok(changed >= 0, `missing final DEC ${mode} mode write`);
  assert.equal(raw[changed + prefix.length], restored, `final DEC ${mode} mode`);
}

function assertHandoff(raw: string, active: string): void {
  assert.equal(
    readFileSync(ttyAfter, "utf8"),
    readFileSync(ttyBefore, "utf8"),
    "Pi must restore the shell's termios state",
  );
  assertRestoredMode(raw, 1049, "l");
  assertRestoredMode(raw, 25, "h");
  assertRestoredMode(raw, 7, "h");
  assertRestoredMode(raw, 2004, "l");
  for (const mode of [1000, 1002, 1003, 1004, 1006]) {
    assertRestoredMode(raw, mode, "l");
  }
  if (active.includes(`${escape}[>7u`)) {
    assert.ok(raw.includes(`${escape}[<u`), "release the keyboard protocol stack entry");
  }
  if (active.includes(`${escape}[>4;2m`)) {
    assert.ok(raw.includes(`${escape}[>4;0m`), "release negotiated xterm modified keys");
  }
}

const passed: Array<string> = [];
let bottomFirstRow: string;

try {
  process.stdout.write(`Native evidence: ${root}\n`);

  async function launch(
    argv: Array<string>,
    captureName: string,
    tapPath: string,
  ): Promise<string> {
    tmux(
      "-f",
      tmuxConfig,
      "new-session",
      "-d",
      "-s",
      "journey",
      "-x",
      "90",
      "-y",
      "28",
      "-c",
      join(root, "cwd"),
      shellCommand(argv),
    );
    writeFileSync(tapPath, "");
    tmux("pipe-pane", "-O", "-t", "journey:0.0", `exec /bin/cat >> ${quote(tapPath)}`);
    key("Enter");
    let previous: string | undefined;

    return eventually(captureName, (screen) => {
      assert.match(screen, /TURN_2_LINE_085/u, "CLI fixture did not appear");
      assert.match(screen, /No models available/u, "CLI startup rows did not appear");
      assert.doesNotMatch(screen, /extended-keys/u, "tmux warning appeared despite the config");
      const unchanged = screen === previous;
      previous = screen;
      assert.ok(unchanged, "screen is still changing");
    });
  }

  const baseline = await launch(baseCommand, "baseline-without-extension", baselineRawPath);
  assert.doesNotMatch(readFileSync(baselineRawPath, "utf8"), /❯ (?:LATEST|OLDER)_CONTEXT/u);
  tmux("kill-session", "-t", "journey");
  const screen = await launch(command, "startup", rawPath);
  assert.equal(
    first(screen),
    first(baseline),
    "extension must not permanently reserve a transcript row at live bottom",
  );
  passed.push("live-bottom transcript top row exactly matches unloaded-extension native baseline");
  assert.match(screen, /TURN_2_LINE_085/u);
  noSticky(screen);
  bottomFirstRow = first(screen);
  passed.push(
    "long transcript live bottom has no sticky row (positive offset inferred from 170 transcript lines)",
  );
  const beforeShow = afterLastFrame();
  text("\u001B[<64;10;5M");
  await eventually("wheel-up", (current) => {
    sticky(current, "LATEST_CONTEXT");
    assertSynchronizedRow(rawOutput().slice(beforeShow), first(current));
  });
  key("F9");
  await eventually("wheel-return-to-bottom", noSticky);
  passed.push("native SGR mouse-wheel input activates context without taking editor focus");
  key("F6");
  await eventually("one-row-up", (current) => {
    sticky(current, "LATEST_CONTEXT");
  });
  const styledHeader = first(readFileSync(join(root, "one-row-up.ansi"), "utf8"));
  assert.ok(
    styledHeader.includes("\u001B[38;2;") || styledHeader.includes("\u001B[38;5;"),
    "header has themed foreground",
  );
  assert.ok(
    styledHeader.includes("\u001B[48;2;") || styledHeader.includes("\u001B[48;5;"),
    "header has themed background",
  );
  passed.push(
    "one-row scroll up activates contextual latest prompt with themed foreground/background",
  );
  text("FOCUS_SENTINEL");
  await eventually("focused-history", (current) => {
    assert.match(current, /FOCUS_SENTINEL/u);
    sticky(current, "LATEST_CONTEXT");
  });
  passed.push("editor retains focus while browsing");
  key("C-u");
  await eventually("sentinel-cleared", (current) => {
    assert.doesNotMatch(current, /FOCUS_SENTINEL/u);
  });
  key("F6", 15);
  await eventually("deeper-history", (current) => {
    sticky(current, "LATEST_CONTEXT");
  });
  key("F7");
  await eventually("down-through-history", (current) => {
    sticky(current, "LATEST_CONTEXT");
  });
  passed.push("down-history retains sticky context");
  const beforeReplace = afterLastFrame();
  key("F6", 75);
  await eventually("older-turn", (current) => {
    sticky(current, "OLDER_CONTEXT");
    assert.match(current, /TURN_1_LINE_/u);
    assertSynchronizedRow(rawOutput().slice(beforeReplace), first(current));
  });
  passed.push("older assistant uses preceding older prompt, not latest prompt");
  key("F8");
  await eventually("original-prompt-visible", (current) => {
    assert.match(current, /OLDER_CONTEXT/u);
    noSticky(current);
  });
  passed.push("original visible prompt suppresses duplicate");
  const beforeHide = afterLastFrame();
  key("F9");
  await eventually("bottom-reclaimed", (current) => {
    noSticky(current);
    assert.equal(first(current), bottomFirstRow);
    assert.match(current, /TURN_2_LINE_085/u);
    assertSynchronizedRow(rawOutput().slice(beforeHide), first(current));
  });
  passed.push(
    "synchronizedStickyRows",
    "bottom hides header and restores original top transcript row",
  );
  key("F6");
  const beforeResize = await eventually("one-row-up-before-resize", (current) => {
    sticky(current, "LATEST_CONTEXT");
  });
  const topReply = /TURN_2_LINE_\d+/u.exec(beforeResize)?.[0] ?? "no reply row on screen";
  tmux("resize-window", "-t", "journey:0", "-x", "34", "-y", "22");
  await eventually("narrow-reflow-context", (current) => {
    assert.equal(/TURN_\d_LINE_\d+/u.exec(current)?.[0], topReply);
    sticky(current, "LATEST_CONTEXT");
  });
  passed.push("narrow reflow keeps the top reply row under its own prompt");
  key("F9");
  await eventually("narrow-live-bottom", noSticky);
  key("F6");
  await eventually("unicode-narrow", (current) => {
    sticky(current, "LATEST_CONTEXT");
    assert.match(first(current), /…/u);
    assert.match(first(current), /漢字/u);
  });
  passed.push("Unicode narrow viewport keeps one truncated context row");
  text("/reload");
  key("Enter");
  await eventually("reloaded", (current) => {
    assert.match(current, /Reloaded\s+keybindings/u);
  });
  key("F9");
  await eventually("reload-bottom", noSticky);
  key("F6");
  await eventually("after-reload", (current) => {
    sticky(current, "LATEST_CONTEXT");
  });
  passed.push("reload reattaches without duplicate context row");
  tmux("resize-window", "-t", "journey:0", "-x", "90", "-y", "28");
  key("F9");
  await eventually("widened-live-bottom", (current) => {
    noSticky(current);
    assert.ok(first(current).length > 34, "the pane has not widened");
    assert.doesNotMatch(current, /Jump to latest message/u);
  });

  async function toggleTuiMode(
    expected: string,
    captureName: string,
    check: (screen: string) => void,
  ): Promise<string> {
    text("/settings");
    key("Enter");
    await eventually(`${captureName}-selector`, (current) => {
      assert.match(current, /Type to search/u);
    });
    text("TUI mode");
    await eventually(`${captureName}-filtered`, (current) => {
      assert.match(current, /> TUI mode/u);
    });
    key("Enter");
    await eventuallyMode(expected);
    key("Escape");

    return eventually(captureName, (current) => {
      assert.doesNotMatch(current, /Type to search/u);
      assert.match(current, new RegExp(`TUI mode: ${expected}`, "u"));
      assert.match(current, EDITOR_READY, "the editor has not replaced the settings selector");
      check(current);
    });
  }

  await toggleTuiMode("regular", "regular-mode", noSticky);
  await eventuallyMode("regular");
  await toggleTuiMode("fullscreen", "fullscreen-mode", () => undefined);
  await eventuallyMode("fullscreen");
  key("F9");
  await eventually("fullscreen-bottom", noSticky);
  const beforeRestore = afterLastFrame();
  key("F6");
  await eventually("fullscreen-restored", (current) => {
    sticky(current, "LATEST_CONTEXT");
    assertSynchronizedRow(rawOutput().slice(beforeRestore), first(current));
  });
  passed.push("native regular/fullscreen switches detach and reattach correctly");

  const activeOutput = rawOutput();
  assert.ok(activeOutput.includes(`${escape}[?1049h`));
  assert.ok(activeOutput.includes(`${escape}[?2004h`));
  key("C-d");
  await eventually("quit-handoff", (current) => {
    assert.ok(current.includes(`${shellReady}0`), "Pi did not return successfully to its shell");
  });
  await eventually("quit-output", () => {
    const quitOutput = rawOutput().slice(activeOutput.length);
    assert.ok(
      quitOutput.includes(`${shellReady}0`),
      "shell marker has not reached the raw PTY tap",
    );
    assertHandoff(quitOutput, activeOutput.slice(activeOutput.lastIndexOf(`${escape}[?1049h`)));
  });
  text(cookedSentinel);
  key("Enter");
  await eventually("cooked-input", (current) => {
    assert.ok(
      current.includes(`${shellAck}${cookedSentinel}`),
      "same shell must read cooked input",
    );
    assert.ok(
      current.split("\n").includes(cookedSentinel),
      "terminal line discipline must echo input",
    );
  });
  passed.push("cookedTerminalHandoff");
} catch (error) {
  writeFileSync(
    join(root, "failure.txt"),
    error instanceof Error ? String(error.stack) : String(error),
  );
  throw error;
} finally {
  writeFileSync(
    join(root, "result.json"),
    JSON.stringify(
      {
        version: manifest.version,
        evidence: root,
        command,
        environment: env,
        passed,
        providerSafety:
          "fixture replay only; no model prompts submitted; requests not instrumented",
        terminal: "real tmux PTY + native CLI",
        actions,
      },
      null,
      2,
    ),
  );
  actions.push(["kill-server"]);
  spawnSync(tmuxBin, ["-S", socket, "kill-server"], { env, timeout: 10_000 });
  if (process.env.PI_SCROLL_CONTEXT_KEEP_EVIDENCE === undefined) {
    rmSync(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
  }
}

process.stdout.write(
  JSON.stringify(
    {
      version: manifest.version,
      evidence: root,
      providerSafety: "fixture replay only; no model prompts submitted; requests not instrumented",
      passed,
    },
    null,
    2,
  ),
);
