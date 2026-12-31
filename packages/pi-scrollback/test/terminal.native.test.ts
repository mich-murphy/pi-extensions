import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { stripTerminalSequences } from "../../../node_modules/@earendil-works/pi-tui/dist/utils.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const packageDir = join(repo, "node_modules/@earendil-works/pi-coding-agent");
const cli = join(repo, "node_modules/.bin/pi");
const extension = join(repo, "packages/pi-scrollback/index.ts");
const flags = [
  "--offline",
  "--no-extensions",
  "--no-skills",
  "--no-prompt-templates",
  "--no-themes",
  "--no-context-files",
  "--no-tools",
  "--no-mcp",
];
const errors = /Failed to load extension|Extension error/u;
const latest = "LATEST_CONTEXT 漢字 👩‍💻 é and some more words for clipping";
const older = "OLDER_CONTEXT";
const end = "TURN_2_LINE_085";
const f6 = "\u001B[17~";
const f7 = "\u001B[18~";
const f8 = "\u001B[19~";
const f9 = "\u001B[20~";
const syncOpen = "\u001B[?2026h";
const syncClose = "\u001B[?2026l";
const clearTop = "\u001B[1;1H\u001B[2K";
const linkReset = "\u001B]8;;\u0007";

function shellQuote(word: string) {
  return `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

async function bounded<T>(label: string, result: Promise<T>, limit = 2500): Promise<T> {
  const abort = AbortSignal.timeout(limit);
  return new Promise((resolve, reject) => {
    const fail = () => {
      reject(new Error(`Timed out waiting for ${label}`));
    };
    abort.addEventListener("abort", fail, { once: true });
    void result.then(resolve, reject).finally(() => {
      abort.removeEventListener("abort", fail);
    });
  });
}

function sandbox() {
  const root = mkdtempSync("/tmp/psb-");
  const home = join(root, "home");
  const agent = join(root, "agent");
  for (const path of [home, agent]) {
    mkdirSync(path);
  }
  const settings = join(agent, "settings.json");
  writeFileSync(
    settings,
    JSON.stringify({
      tuiMode: "fullscreen",
      fullscreenScrollbar: "hidden",
      fullscreenExitOutput: "resume-hint",
      theme: "dark",
      quietStartup: true,
      defaultProjectTrust: "never",
      enableInstallTelemetry: false,
      cacheWarming: "off",
      doubleEscapeAction: "none",
    }),
  );
  writeFileSync(
    join(agent, "keybindings.json"),
    JSON.stringify({
      "tui.altScreen.lineUp": "f6",
      "tui.altScreen.lineDown": "f7",
      "tui.altScreen.top": "f8",
      "tui.altScreen.bottom": "f9",
    }),
  );
  return {
    root,
    agent,
    settings,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: root,
      NODE_DISABLE_COMPILE_CACHE: "1",
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      SHELL: "/bin/sh",
      TMPDIR: root,
    },
  };
}

function seedSession(root: string, name: string) {
  const stamp = 1_700_000_000_000;
  const timestamp = new Date(stamp).toISOString();
  const lines = [
    { type: "session", version: 3, id: `scrollback-${name}`, timestamp, cwd: root },
  ].map((entry) => JSON.stringify(entry));
  let parentId: string | null = null;
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (const [i, prompt] of [older, latest].entries()) {
    const answer = Array.from(
      { length: 85 },
      (_, row) =>
        `TURN_${i + 1}_LINE_${String(row + 1).padStart(3, "0")} reply text that fits on the wide terminal`,
    ).join("\n");
    for (const message of [
      { role: "user", content: prompt, timestamp: stamp },
      {
        role: "assistant",
        content: [{ type: "text", text: answer }],
        api: "anthropic-messages",
        provider: "replay",
        model: "replay-model",
        stopReason: "stop",
        usage,
        timestamp: stamp,
      },
    ]) {
      const id = String(lines.length).padStart(8, "0");
      lines.push(JSON.stringify({ type: "message", id, parentId, timestamp, message }));
      parentId = id;
    }
  }
  const path = join(root, `${name}.jsonl`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

function shell(root: string, name: string, extra: Array<string>) {
  const command = [process.execPath, cli, ...flags, "--session", seedSession(root, name), ...extra]
    .map((word) => shellQuote(word))
    .join(" ");
  return `before=$(stty -g); printf 'PTY_BEFORE=%s\\n' "$before"; ${command}; status=$?; printf 'PTY_RETURN_STATUS=%s\\nPTY_AFTER=%s\\n' "$status" "$(stty -g)"; IFS= read -r line; printf 'PTY_SHELL_READ=%s\\n' "$line"; IFS= read -r held`;
}

function decodeOutput(line: string) {
  return Buffer.from(
    line.replaceAll(/\\(?<octal>[0-7]{3})/gu, (_match, octal: string) =>
      String.fromCodePoint(Number.parseInt(octal, 8)),
    ),
    "latin1",
  );
}

function terminal(isolation: ReturnType<typeof sandbox>, initialCommand: string) {
  const socket = join(isolation.root, "tmux");
  const config = join(isolation.root, "tmux.conf");
  writeFileSync(config, "set -g extended-keys on\nset -g extended-keys-format csi-u\n");
  const args = ["-S", socket, "-f", config];
  const child = spawn(
    "tmux",
    [...args, "-C", "new-session", "-x", "90", "-y", "28", shellCommand(initialCommand)],
    {
      cwd: isolation.root,
      env: isolation.env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let current: Array<string> | undefined;
  let remainder = "";
  let stderr = "";
  const history = new Map<string, string>();
  const decoders = new Map<string, StringDecoder>();
  const listeners = new Set<() => void>();
  const pending: Array<PromiseWithResolvers<Array<string>>> = [
    Promise.withResolvers<Array<string>>(),
  ];
  const boot = pending[0]?.promise ?? Promise.reject(new Error("No initial tmux command"));
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      for (const item of pending.splice(0)) {
        item.reject(new Error(`Private tmux closed: ${stderr}`));
      }
      resolve();
    });
    child.once("error", (error) => {
      stderr += error.message;
    });
    child.stdin.on("error", (error) => {
      stderr += error.message;
    });
  });
  child.stderr.setEncoding("utf8").on("data", (part: string) => {
    stderr += part;
  });
  function recordOutput(line: string) {
    const notice = /^%output (?<pane>%\d+) (?<bytes>.*)$/u.exec(line);
    const pane = notice?.groups?.pane;
    if (pane !== undefined) {
      const decoder = decoders.get(pane) ?? new StringDecoder("utf8");
      decoders.set(pane, decoder);
      history.set(
        pane,
        (history.get(pane) ?? "") + decoder.write(decodeOutput(notice?.groups?.bytes ?? "")),
      );
    }
  }
  child.stdout.setEncoding("latin1").on("data", (part: string) => {
    const complete = `${remainder}${part}`.split("\n");
    remainder = complete.pop() ?? "";
    for (const line of complete) {
      if (line.startsWith("%begin ")) {
        current = [];
      } else if (line.startsWith("%end ") || line.startsWith("%error ")) {
        const reply = pending.shift();
        if (line.startsWith("%end ")) {
          reply?.resolve(current ?? []);
        } else {
          reply?.reject(new Error(`tmux: ${(current ?? []).join(" ")}`));
        }
        current = undefined;
      } else if (current === undefined) {
        recordOutput(line);
      } else {
        current.push(Buffer.from(line, "latin1").toString("utf8"));
      }
    }
    for (const listener of listeners) {
      listener();
    }
  });
  async function run(text: string) {
    const reply = Promise.withResolvers<Array<string>>();
    pending.push(reply);
    child.stdin.write(`${text}\n`);
    return bounded(`tmux command ${text.split(" ")[0]}`, reply.promise);
  }
  const raw = (pane: string) => history.get(pane) ?? "";
  async function output(
    pane: string,
    since: number,
    label: string,
    ready: (bytes: string) => boolean,
  ) {
    const reply = Promise.withResolvers<string>();
    const check = () => {
      const bytes = raw(pane).slice(since);
      if (ready(bytes)) {
        reply.resolve(bytes);
      }
    };
    listeners.add(check);
    check();
    try {
      return await bounded(label, reply.promise).catch((error: unknown) => {
        throw new Error(
          `${String(error)}; terminal output: ${JSON.stringify(raw(pane).slice(since)).slice(-900)}`,
          { cause: error },
        );
      });
    } finally {
      listeners.delete(check);
    }
  }
  return {
    raw,
    output,
    async ready() {
      await bounded("the private tmux server", boot);
      await run("refresh-client -C 90x28");
      const result = await run("display-message -p '#{pane_id}'");
      return result[0] ?? "";
    },
    async open(script: string) {
      const result = await run(`new-window -P -F '#{pane_id}' ${shellQuote(shellCommand(script))}`);
      return result[0] ?? "";
    },
    async send(pane: string, bytes: string) {
      const hex = [...Buffer.from(bytes)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join(" ");
      await run(`send-keys -t ${pane} -H ${hex}`);
    },
    async screen(pane: string) {
      const result = await run(`capture-pane -p -t ${pane}`);
      return result.map((line) => line.trimEnd());
    },
    async resize(pane: string, width: number, height: number) {
      await run(`resize-window -t ${pane} -x ${width} -y ${height}`);
    },
    async close() {
      child.stdin.end("kill-server\n");
      try {
        await bounded("private tmux shutdown", closed, 1000);
      } catch {
        const stop = spawn("tmux", [...args, "kill-server"], {
          cwd: isolation.root,
          env: isolation.env,
          stdio: "ignore",
        });
        await bounded(
          "private tmux cleanup",
          new Promise<void>((resolve) => {
            stop.once("close", () => {
              resolve();
            });
          }),
          1000,
        );
        await bounded("private tmux client exit", closed, 1000);
      }
    },
  };
}

type Terminal = ReturnType<typeof terminal>;

function frames(bytes: string) {
  return bytes
    .split(syncOpen)
    .slice(1)
    .flatMap((chunk) => {
      const endOfFrame = chunk.indexOf(syncClose);
      return endOfFrame < 0 ? [] : [chunk.slice(0, endOfFrame)];
    });
}

function firstRow(frame: string) {
  return frame.split(clearTop)[1]?.split("\u001B[2;1H")[0];
}

function lineText(bytes: string) {
  return stripTerminalSequences(bytes).replaceAll(/\s+/gu, " ").trim();
}

async function change(
  pty: Terminal,
  pane: string,
  keys: string,
  label: string,
  ready: (bytes: string) => boolean,
) {
  const offset = pty.raw(pane).length;
  await pty.send(pane, keys);
  return pty.output(pane, offset, label, ready);
}

async function topUpdate(
  pty: Terminal,
  pane: string,
  keys: string,
  label: string,
  expected: string,
) {
  const bytes = await change(pty, pane, keys, label, (raw) =>
    frames(raw).some((frame) => lineText(firstRow(frame) ?? "").startsWith(expected)),
  );
  return { bytes, screen: await pty.screen(pane) };
}

function assertFirstRowFrame(bytes: string, expected: string) {
  const matched = frames(bytes).find(
    (frame) => stripTerminalSequences(firstRow(frame) ?? "").trimEnd() === expected,
  );
  const row = firstRow(matched ?? "") ?? "";
  expect(matched).toContain(`${clearTop}${row}\u001B[2;1H`);
  expect(row.endsWith(linkReset)).toBe(true);
  expect(stripTerminalSequences(row.slice(0, -linkReset.length)).trimEnd()).toBe(expected);
  const outside = bytes
    .split(syncOpen)
    .map((part, i) =>
      i > 0 && part.includes(syncClose)
        ? part.slice(part.indexOf(syncClose) + syncClose.length)
        : part,
    )
    .join("");
  expect(outside).not.toContain(clearTop);
  return row;
}

function assertNoHeader(screen: Array<string>) {
  expect(screen.filter((line) => line.startsWith("❯"))).toStrictEqual([]);
}

async function changeMode(pty: Terminal, pane: string, settings: string, mode: string) {
  await change(pty, pane, "/settings\r", "settings selector", (raw) =>
    lineText(raw).includes("Type to search"),
  );
  await change(
    pty,
    pane,
    "TUI mode",
    "filtered TUI mode setting",
    (raw) => lineText(raw).includes("TUI mode") && lineText(raw).includes("Interface layout"),
  );
  const setting = await change(pty, pane, "\r", `saved ${mode} setting`, (raw) => {
    const text = lineText(raw);
    return (
      text.includes(`TUI mode ${mode}`) &&
      text.includes(`TUI mode: ${mode}`) &&
      (mode === "fullscreen" ? raw.endsWith(syncClose) : text.includes("replay-model"))
    );
  });
  expect(JSON.parse(readFileSync(settings, "utf8"))).toMatchObject({ tuiMode: mode });
  const bytes = await change(
    pty,
    pane,
    "\u001B",
    `${mode} editor and footer after closing settings`,
    (raw) =>
      raw.split("─".repeat(20)).length >= 3 &&
      (mode === "fullscreen" ? raw.endsWith(syncClose) : raw.includes("replay-model")),
  );
  expect(bytes).not.toContain("modesettings");
  const screen = await pty.screen(pane);
  expect(lineText(setting + bytes) + screen.join("\n")).toContain(`TUI mode: ${mode}`);
  expect(screen.join("\n")).toMatch(/───+\n[ \n]*───+\n(?:[^\n]*\n)?[^\n]*replay-model/u);
  return screen;
}

describe("Offline executable and fullscreen terminal", () => {
  test("The pinned executable loads the explicit extension for a noninteractive model listing", async () => {
    const isolation = sandbox();
    const child = spawn(
      process.execPath,
      [cli, ...flags, "--extension", extension, "--list-models", "scrollback-nonexistent-model"],
      {
        cwd: isolation.root,
        env: isolation.env,
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.timeout(2500),
      },
    );
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      output += text;
    });
    const ended = Promise.withResolvers<{ code: number | null; signal: string | null }>();
    const spawnErrors: Array<Error> = [];
    child.on("error", (error) => {
      spawnErrors.push(error);
    });
    child.once("close", (code, signal) => {
      ended.resolve({ code, signal });
    });
    try {
      expect(JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"))).toMatchObject({
        version: "1.12.0",
      });
      await expect(
        bounded("offline model listing to exit", ended.promise, 3000),
      ).resolves.toStrictEqual({ code: 0, signal: null });
      expect(spawnErrors).toStrictEqual([]);
      expect(output).not.toMatch(errors);
      expect(output).toContain("No models available.");
    } finally {
      child.kill();
      await bounded("model listing cleanup", ended.promise);
      rmSync(isolation.root, { recursive: true, force: true });
    }
  });

  test("Fullscreen history paints synchronized rows, survives resize and mode changes, and returns a cooked shell", async () => {
    const isolation = sandbox();
    writeFileSync(
      join(isolation.agent, "models.json"),
      JSON.stringify({
        providers: {
          replay: {
            baseUrl: "http://127.0.0.1:1/v1",
            api: "anthropic-messages",
            apiKey: "offline-fixture",
            models: [{ id: "replay-model" }],
          },
        },
      }),
    );
    const pty = terminal(isolation, shell(isolation.root, "baseline", []));
    try {
      const baseline = await pty.ready();
      await pty.output(baseline, 0, "unloaded Pi live transcript", liveReady);
      const plain = await pty.screen(baseline);
      assertNoHeader(plain);
      await change(pty, baseline, "\u0004", "unloaded Pi to exit", (raw) =>
        raw.includes("PTY_RETURN_STATUS=0"),
      );
      const pane = await pty.open(shell(isolation.root, "loaded", ["--extension", extension]));
      await pty.output(pane, 0, "loaded Pi live transcript", liveReady);
      const live = await pty.screen(pane);
      const liveTop = leading(live);
      expect(live).toHaveLength(28);
      expect(live[0]).toBe(plain[0]);
      expect(live.join("\n")).toContain(end);
      assertNoHeader(live);
      const startup = pty.raw(pane);
      expect(startup).not.toMatch(errors);
      expect(startup).toContain("\u001B[?1049h");
      expect(startup).toContain("\u001B[?2004h");

      const shown = await topUpdate(
        pty,
        pane,
        "\u001B[<64;10;5M",
        "sticky row from mouse wheel",
        "❯ LATEST_CONTEXT",
      );
      expect(shown.screen[0]).toBe(`❯ ${latest}`);
      const themed = assertFirstRowFrame(shown.bytes, `❯ ${latest}`);
      expect(themed).toContain("\u001B[38;");
      expect(themed).toContain("\u001B[48;");
      const wheelHidden = await topUpdate(
        pty,
        pane,
        f9,
        "hide the wheel-opened sticky row",
        lineText(liveTop),
      );
      expect(wheelHidden.screen[0]).toBe(liveTop);
      assertFirstRowFrame(wheelHidden.bytes, liveTop);
      const oneUp = await topUpdate(pty, pane, f6, "one line up with F6", "❯ LATEST_CONTEXT");
      const initialReply = replyNumber(oneUp.screen[1]);
      expect(initialReply).toBeGreaterThan(16);
      await change(pty, pane, "FOCUS_SENTINEL", "focused editor input", (raw) =>
        raw.includes("FOCUS_SENTINEL"),
      );
      const focused = await pty.screen(pane);
      expect(focused.join("\n")).toContain("FOCUS_SENTINEL");
      await change(pty, pane, "\u0015", "clear focused editor", (raw) => frames(raw).length > 0);
      const cleared = await pty.screen(pane);
      expect(cleared.join("\n")).not.toContain("FOCUS_SENTINEL");
      await change(
        pty,
        pane,
        f6.repeat(15),
        "fifteen lines up",
        replyInSecondRow(initialReply - 15),
      );
      const fifteenUp = await pty.screen(pane);
      expect(fifteenUp[0]).toBe(`❯ ${latest}`);
      expect(replyNumber(fifteenUp[1])).toBe(initialReply - 15);
      await change(pty, pane, f7, "one line back down", replyInSecondRow(initialReply - 14));
      const oneDown = await pty.screen(pane);
      expect(oneDown[0]).toBe(`❯ ${latest}`);
      expect(replyNumber(oneDown[1])).toBe(initialReply - 14);
      const replaced = await topUpdate(
        pty,
        pane,
        f6.repeat(75),
        "replacement sticky row for the older turn",
        "❯ OLDER_CONTEXT",
      );
      expect(replaced.screen[0]).toBe(`❯ ${older}`);
      expect(replaced.screen[1]).toMatch(/TURN_1_LINE_/u);
      assertFirstRowFrame(replaced.bytes, `❯ ${older}`);
      await change(pty, pane, f8, "original prompt at the top", (raw) =>
        frames(raw).some((frame) => frame.includes(older)),
      );
      const start = await pty.screen(pane);
      expect(start.filter((line) => line.includes(older))).toStrictEqual([` ${older}`]);
      assertNoHeader(start);
      const hidden = await topUpdate(
        pty,
        pane,
        f9,
        "hide sticky row at live bottom",
        lineText(liveTop),
      );
      expect(hidden.screen[0]).toBe(live[0]);
      expect(hidden.screen.join("\n")).toContain(end);

      const before = await topUpdate(
        pty,
        pane,
        f6,
        "browse latest before resize",
        "❯ LATEST_CONTEXT",
      );
      const firstReply = /TURN_2_LINE_\d{3}/u.exec(before.screen.join("\n"))?.[0];
      expect(firstReply).toBeDefined();
      const offset = pty.raw(pane).length;
      await pty.resize(pane, 34, 22);
      await pty.output(pane, offset, "narrow fullscreen reflow", (raw) =>
        frames(raw).some((frame) => hasEllipsis(frame)),
      );
      const narrow = await pty.screen(pane);
      expect(narrow).toHaveLength(22);
      expect(narrow[0]).toMatch(/^❯ LATEST_CONTEXT/u);
      expect(/TURN_2_LINE_\d{3}/u.exec(narrow.join("\n"))?.[0]).toBe(firstReply);
      await change(pty, pane, f9, "narrow live bottom", (raw) =>
        frames(raw).some((frame) => frame.includes(clearTop)),
      );
      assertNoHeader(await pty.screen(pane));
      const clipped = await topUpdate(pty, pane, f6, "narrow sticky label", "❯ LATEST_CONTEXT");
      expect(clipped.screen.filter((line) => line.startsWith("❯"))).toStrictEqual([
        expect.stringMatching(/^❯ LATEST_CONTEXT.*漢字.*…$/u),
      ]);

      await resizeWide(pty, pane);
      await change(pty, pane, f9, "wide live bottom", (raw) => frames(raw).length > 0);
      const wide = await pty.screen(pane);
      assertNoHeader(wide);
      expect(wide[0]?.length).toBeGreaterThan(34);
      expect(wide.join("\n")).not.toContain("Jump to latest message");

      const reloadWidth = pty.raw(pane).length;
      await pty.resize(pane, 34, 22);
      await pty.output(pane, reloadWidth, "narrow live editor before reload", (raw) =>
        frames(raw).some((frame) => frame.includes("─".repeat(34))),
      );
      await topUpdate(pty, pane, f6, "browse narrow before reload", "❯ LATEST_CONTEXT");
      await change(pty, pane, "/reload\r", "keybindings to reload", reloadFinished);
      await change(pty, pane, f9, "F9 after reload", (raw) => frames(raw).length > 0);
      const reloadedLive = await pty.screen(pane);
      expect(reloadedLive.join("\n")).toMatch(/Reloaded\s+keybindings/u);
      assertNoHeader(reloadedLive);
      const reloaded = await topUpdate(pty, pane, f6, "F6 after reload", "❯ LATEST_CONTEXT");
      expect(reloaded.screen[0]).toMatch(/^❯ LATEST_CONTEXT/u);
      await resizeWide(pty, pane);
      await change(pty, pane, f9, "live editor before settings", (raw) => frames(raw).length > 0);

      assertNoHeader(await changeMode(pty, pane, isolation.settings, "regular"));
      await changeMode(pty, pane, isolation.settings, "fullscreen");
      await pty.send(pane, f9);
      const restored = await topUpdate(
        pty,
        pane,
        f6,
        "sticky row after fullscreen restoration",
        "❯ LATEST_CONTEXT",
      );
      expect(restored.screen[0]).toBe(`❯ ${latest}`);
      assertFirstRowFrame(restored.bytes, `❯ ${latest}`);

      await assertReloadKeepsScrollbackOff(pty, pane);

      const active = pty.raw(pane);
      const final = await change(pty, pane, "\u0004", "Pi to return to its original shell", (raw) =>
        /PTY_AFTER=[^\r\n]+\r?\n/u.test(raw),
      );
      expect(final).toContain("PTY_RETURN_STATUS=0");
      const beforeMode = /PTY_BEFORE=(?<mode>[^\r\n]+)/u.exec(active)?.groups?.mode;
      expect(beforeMode).toBeDefined();
      expect(/PTY_AFTER=(?<mode>[^\r\n]+)/u.exec(final)?.groups?.mode).toBe(beforeMode);
      for (const mode of [1049, 2004, 1000, 1002, 1003, 1004, 1006]) {
        expect(final).toContain(`\u001B[?${mode}l`);
      }
      for (const mode of [25, 7]) {
        expect(final).toContain(`\u001B[?${mode}h`);
      }
      expectKeyboardReset(active, final);
      const cooked = await change(
        pty,
        pane,
        "PTY_COOKED_SENTINEL\r",
        "cooked shell echo and read",
        (raw) => raw.includes("PTY_SHELL_READ=PTY_COOKED_SENTINEL"),
      );
      expect(cooked).toMatch(
        /(?:^|\r?\n)PTY_COOKED_SENTINEL\r?\nPTY_SHELL_READ=PTY_COOKED_SENTINEL/u,
      );
      expect(pty.raw(pane)).not.toMatch(errors);
    } finally {
      try {
        await pty.close();
      } finally {
        rmSync(isolation.root, { recursive: true, force: true });
      }
    }
  });
});

function expectKeyboardReset(active: string, final: string) {
  const required = [
    ["\u001B[>7u", "\u001B[<u"],
    ["\u001B[>4;2m", "\u001B[>4;0m"],
  ] as const;
  const enabled = required.filter(([entry]) => active.includes(entry));
  expect(enabled.filter(([, exit]) => !final.includes(exit))).toStrictEqual([]);
}

function reloadFinished(raw: string) {
  const last = frames(raw).at(-1) ?? "";
  const text = lineText(last);
  return (
    lineText(raw).includes("Reloading keybindings") &&
    !text.includes("Reloading keybindings") &&
    (last.includes("❯ LATEST_CONTEXT") || text.includes("Reloaded keybindings"))
  );
}

function leading(screen: Array<string>) {
  return screen[0] ?? "";
}

function liveReady(bytes: string) {
  return frames(bytes).some((frame) => frame.includes(end));
}

function hasEllipsis(frame: string) {
  return firstRow(frame)?.includes("…") === true;
}

function replyNumber(line = "") {
  return Number(/TURN_2_LINE_(?<id>\d{3})/u.exec(line)?.groups?.id);
}

function replyInSecondRow(id: number) {
  return (raw: string) =>
    frames(raw).some(
      (frame) =>
        replyNumber(frame.split("\u001B[2;1H\u001B[2K")[1]?.split("\u001B[3;1H")[0]) === id,
    );
}

function shellCommand(text: string) {
  return `/bin/sh -c ${shellQuote(text)}`;
}

async function resizeWide(pty: Terminal, pane: string) {
  const offset = pty.raw(pane).length;
  await pty.resize(pane, 90, 28);
  await pty.output(pane, offset, "wide fullscreen reflow", (raw) =>
    frames(raw).some((frame) => frame.includes("─".repeat(90))),
  );
}

async function assertReloadKeepsScrollbackOff(pty: Terminal, pane: string) {
  await topUpdate(pty, pane, f9, "live editor before disabling scrollback", "TURN_2_LINE_");
  await change(pty, pane, "/scrollback off\r", "scrollback disabled confirmation", (raw) =>
    frames(raw).some((frame) => frame.includes("Scrollback is off for this session.")),
  );
  await change(pty, pane, "/reload\r", "reload to finish with scrollback disabled", (raw) =>
    frames(raw).some((frame) => /Reloaded\s+keybindings/u.test(lineText(frame))),
  );
  const live = await pty.screen(pane);
  const previous = replyNumber(live[0]);
  expect(previous).toBeGreaterThan(1);
  await change(
    pty,
    pane,
    f6,
    "browse one line up after reloading with scrollback disabled",
    (raw) =>
      frames(raw).some(
        (frame) =>
          replyNumber(firstRow(frame)) === previous - 1 ||
          (firstRow(frame)?.includes("❯") ?? false),
      ),
  );
  const off = await pty.screen(pane);
  assertNoHeader(off);
  expect(replyNumber(off[0])).toBe(previous - 1);
  const enabled = await topUpdate(
    pty,
    pane,
    "/scrollback on\r",
    "explicitly reenabled sticky row",
    "❯ LATEST_CONTEXT",
  );
  expect(enabled.screen[0]).toBe(`❯ ${latest}`);
  expect(replyNumber(enabled.screen[1])).toBe(previous - 1);
}
