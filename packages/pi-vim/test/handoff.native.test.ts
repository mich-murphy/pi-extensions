import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";

const draft = "VIM_DRAFT 界 👩‍💻\n  next e\u0301  ";
const cli = fileURLToPath(new URL("../../../node_modules/.bin/pi", import.meta.url));
const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const node = process.execPath;
const relay = String.raw`
import errno, fcntl, os, pty, select, signal, struct, sys, termios

pid, master = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 120, 0, 0))
    os.execv(sys.argv[1], sys.argv[1:])
try:
    while True:
        ready, _, _ = select.select([0, master], [], [])
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                break
            os.write(master, data)
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError as e:
                if e.errno != errno.EIO:
                    raise
                break
            if not data:
                break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
finally:
    os.close(master)
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
`;

function probe(output: string): string {
  return `
import { writeFileSync } from "node:fs";
import vim from ${JSON.stringify(entry)};

export default function(pi) {
  let command;
  let tui;
  let factory;
  let phase = "starting";
  let submissions = 0;
  pi.on("input", () => { submissions++; return { action: "handled" }; });
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.setFooter((terminal) => {
      tui = terminal;
      return { render: () => ["HANDOFF_PHASE_" + phase], invalidate() {} };
    });
    const defaultEditor = Reflect.get(tui, "focusedComponent");
    Object.defineProperty(defaultEditor, "onExtensionShortcut", {
      configurable: true,
      set(handler) {
        Object.defineProperty(defaultEditor, "onExtensionShortcut", {
          value: handler, configurable: true, writable: true, enumerable: true,
        });
        factory = ctx.ui.getEditorComponent();
        record("startup", ctx);
      },
    });
  });
  vim({
    on: pi.on,
    appendEntry: pi.appendEntry,
    registerCommand(name, options) {
      command = options.handler;
      pi.registerCommand(name, options);
    },
  });
  function record(next, ctx) {
    const active = Reflect.get(tui, "focusedComponent");
    const advertised = ctx.ui.getEditorComponent();
    writeFileSync(${JSON.stringify(output)}, JSON.stringify({
      text: ctx.ui.getEditorText(),
      activeText: active.getText(),
      cursor: active.getCursor(),
      advertised: advertised === undefined ? "default" : advertised === factory ? "vim" : "foreign",
      submissions,
    }));
    phase = next;
    tui.requestRender(true);
  }
  pi.registerShortcut("f6", { handler(ctx) { ctx.ui.setEditorText(${JSON.stringify(draft)}); record("seed", ctx); } });
  pi.registerShortcut("f7", { async handler(ctx) { await command("off", ctx); record("off", ctx); } });
  pi.registerShortcut("f8", { async handler(ctx) { await command("on", ctx); record("on", ctx); } });
}
`;
}

function screenReader(child: ReturnType<typeof spawn>) {
  let output = "";
  let errors = "";
  if (!child.stdout) {
    throw new Error("Pi PTY relay has no stdout");
  }
  const stdout = child.stdout;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    errors += chunk;
  });
  stdout.setEncoding("utf8");
  stdout.on("data", (chunk: string) => {
    output += chunk;
  });
  const diagnostics = () => stripVTControlCharacters(`${output}\n${errors}`);
  return async (phase: string) =>
    new Promise<string>((resolve, reject) => {
      const marker = `HANDOFF_PHASE_${phase}`;
      const start = "\u001b[?2026h";
      const end = "\u001b[?2026l";
      function finish() {
        clearTimeout(deadline);
        stdout.off("data", read);
        child.off("close", closed);
        child.off("error", failed);
      }
      function closed() {
        finish();
        reject(new Error(`Pi closed before drawing ${phase}: ${diagnostics()}`));
      }
      function failed(error: Error) {
        finish();
        reject(new Error(`Could not start Pi PTY relay for ${phase}`, { cause: error }));
      }
      function read() {
        const marked = output.indexOf(marker);
        const finished = marked < 0 ? -1 : output.indexOf(end, marked);
        if (finished < 0) {
          return;
        }
        const begin = output.lastIndexOf(start, marked);
        if (begin < 0) {
          return;
        }
        const frame = output.slice(begin + start.length, finished);
        output = output.slice(finished + end.length);
        finish();
        resolve(stripVTControlCharacters(frame));
      }
      const deadline = globalThis.setTimeout(
        () => {
          finish();
          reject(new Error(`Timed out waiting for Pi to redraw ${phase}: ${diagnostics()}`));
        },
        phase === "startup" ? 2000 : 800,
      );
      stdout.on("data", read);
      child.once("close", closed);
      child.once("error", failed);
      read();
    });
}

const phases = [
  { phase: "seed", input: "\u001b[17~", factory: "vim", insert: true },
  { phase: "off", input: "\u001b[18~", factory: "default", insert: false },
  { phase: "on", input: "\u001b[19~", factory: "vim", insert: true },
];

describe("terminal editor handoff", () => {
  test("real Pi preserves the exact Unicode draft and redraws the active editor in both directions", async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-vim-handoff-"));
    try {
      const home = join(root, "home");
      const agent = join(root, "agent");
      mkdirSync(home);
      mkdirSync(agent);
      const fixture = join(root, "probe.ts");
      const state = join(root, "state.json");
      writeFileSync(fixture, probe(state));
      const child = spawn(
        "python3",
        [
          "-u",
          "-c",
          relay,
          cli,
          "--offline",
          "--no-session",
          "--no-extensions",
          "--no-mcp",
          "--no-tools",
          "--no-skills",
          "--no-themes",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-approve",
          "--tui-mode",
          "fullscreen",
          "-e",
          fixture,
        ],
        {
          cwd: root,
          env: {
            PATH: `${dirname(node)}:/usr/bin:/bin`,
            HOME: home,
            PI_CODING_AGENT_DIR: agent,
            TERM: "xterm-256color",
            LANG: "en_US.UTF-8",
            PI_OFFLINE: "1",
          },
        },
      );
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          resolve();
        });
      });
      child.stdin.on("error", () => undefined);
      try {
        const screen = screenReader(child);
        await expect(screen("startup")).resolves.toContain(" INSERT ");
        expect(JSON.parse(readFileSync(state, "utf8"))).toStrictEqual({
          text: "",
          activeText: "",
          cursor: { line: 0, col: 0 },
          advertised: "vim",
          submissions: 0,
        });
        for (const { phase, input, factory, insert } of phases) {
          child.stdin.write(input);
          const frame = await screen(phase);
          expect(JSON.parse(readFileSync(state, "utf8"))).toStrictEqual({
            text: draft,
            activeText: draft,
            cursor: { line: 1, col: 11 },
            advertised: factory,
            submissions: 0,
          });
          expect(frame).toContain("VIM_DRAFT");
          expect(frame).toContain("next");
          expect(frame.includes(" INSERT ")).toBe(insert);
        }
      } finally {
        child.stdin.end();
        await closed;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
