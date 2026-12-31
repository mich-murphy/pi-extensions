import { existsSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";
import { caffeinateSpawner } from "../caffeinate-process";
import type { CaffeinateNotice } from "../coffee-lifecycle";
import type { Frame, RunningChild } from "./support/child.native";
import { coffeeIndex, isolated, lines, parseFrame, trackCoffee } from "./support/child.native";

const jiti = import.meta.resolve("jiti");
const macHost = `
import { createJiti } from ${JSON.stringify(jiti)};
import { writeFileSync } from 'node:fs';
const coffee = (await createJiti(import.meta.url).import(${JSON.stringify(coffeeIndex)})).default;
const handlers = new Map();
let command;
let idle = false;
const history = [];
const ctx = {
  hasUI: true, isIdle: () => idle,
  sessionManager: { getEntries: () => [], getSessionId: () => 'native-session' },
  ui: { notify: (message, level) => send({ type: 'notice', message, level }) },
};
const pi = {
  on: (event, handler) => handlers.set(event, handler),
  appendEntry: () => {},
  registerCommand: (name, options) => { command = options.handler; },
};
for (const key of ['setInterval', 'setTimeout']) {
  const original = globalThis[key];
  globalThis[key] = (callback, ms, ...args) => {
    const timer = original(callback, ms, ...args);
    history.push([key, ms, timer]);
    return timer;
  };
}
const clear = globalThis.clearInterval;
globalThis.clearInterval = (timer) => {
  history.push(['clearInterval', null, timer]);
  clear(timer);
};
coffee(pi);
const event = (type) => handlers.get(type)({type}, ctx);
const shutdown = () => {
  writeFileSync(process.argv[2], 'shutdown');
  event('session_shutdown');
};
process.once('exit', shutdown);
let pending = '';
for await (const chunk of process.stdin.setEncoding('utf8')) {
  const parts = (pending + chunk).split('\\n');
  pending = parts.pop();
  for (const line of parts) {
  if (line === 'start') { idle = false; event('agent_start'); }
  if (line === 'settle') { idle = true; event('agent_settled'); }
  if (line === 'off' || line === 'on') await command(line, ctx);
  if (line === 'shutdown') shutdown();
  if (line === 'timers') send({ type: 'timers', timers: history.map(([kind, ms, timer]) => [kind, ms, timer.hasRef()]) });
  send({type: 'done', line});
  }
}
`;

type Scope = ReturnType<typeof isolated>;
function mac(scope: Scope) {
  const marker = scope.file("shutdown", "");
  const run = scope.launch(process.execPath, [
    scope.file("host.mjs", trackCoffee + macHost),
    `${marker}.observed`,
  ]);
  const io = lines(run);
  return {
    ...run,
    shutdownMarker: `${marker}.observed`,
    command: async (line: string) => {
      io.send(line);
      const output: Array<Frame> = [];
      const until = `{"type":"done","line":"${line}"}`;
      for (let next = await io.next(); next !== until; next = await io.next()) {
        output.push(parseFrame(next));
      }
      return output;
    },
    next: async () => parseFrame(await io.next()),
  };
}

async function query(scope: Scope, file: string, args: ReadonlyArray<string>) {
  const { child, closed } = scope.launch(file, args);
  const chunks: Array<Buffer> = [];
  child.stdout.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
  });
  const status = await closed;
  return { status, text: Buffer.concat(chunks).toString("utf8") };
}

function getPid(item: object | undefined) {
  if (item === undefined || !("pid" in item) || typeof item.pid !== "number") {
    throw new Error("Expected the PID of the hold just started");
  }
  return item.pid;
}

async function assertMacHold(scope: Scope, hold: object | undefined, host: number | undefined) {
  const pid = getPid(hold);
  expect(hold).toStrictEqual({
    type: "hold",
    pid,
    file: "/usr/bin/caffeinate",
    args: ["-i", "-s", "-w", String(host)],
  });
  const ps = await query(scope, "/bin/ps", ["-p", String(pid), "-o", "command="]);
  expect(ps.status).toStrictEqual({ code: 0, signal: null });
  expect(ps.text.trim()).toBe(`/usr/bin/caffeinate -i -s -w ${host}`);
  const assertions = await query(scope, "/usr/bin/pmset", ["-g", "assertions"]);
  expect(assertions.status).toStrictEqual({ code: 0, signal: null });
  const owned = assertions.text
    .split("\n")
    .filter((line) => line.trimStart().startsWith(`pid ${pid}(`));
  expect(owned.join("\n")).toContain("PreventUserIdleSystemSleep");
  expect(owned.join("\n")).not.toMatch(/DisplaySleep|UserIsActive/u);
  const power = await query(scope, "/usr/bin/pmset", ["-g", "batt"]);
  assertSystemAssertionOnAC(power.text, owned.join("\n"));
  return pid;
}

function assertSystemAssertionOnAC(power: string, owned: string) {
  expect(power).toMatch(/AC Power|Battery Power|UPS Power/u);
  if (power.includes("AC Power")) {
    expect(owned).toContain("PreventSystemSleep");
  }
}

async function assertReleased(scope: Scope, pid: number) {
  const ps = await query(scope, "/bin/ps", ["-p", String(pid), "-o", "pid="]);
  expect(ps.status).toStrictEqual({ code: 1, signal: null });
  expect(ps.text).toBe("");
  const assertions = await query(scope, "/usr/bin/pmset", ["-g", "assertions"]);
  expect(assertions.status).toStrictEqual({ code: 0, signal: null });
  expect(
    assertions.text.split("\n").filter((line) => line.trimStart().startsWith(`pid ${pid}(`)),
  ).toStrictEqual([]);
}

async function awaitRelease(
  host: ReturnType<typeof mac>,
  notices: Array<object>,
  pid: number,
  expected: Array<object>,
) {
  const buffered = notices.find((item) => "type" in item && item.type === "released");
  expect(notices.filter((item) => !("type" in item) || item.type !== "released")).toStrictEqual(
    expected,
  );
  expect(buffered ?? (await host.next())).toStrictEqual({
    type: "released",
    pid,
    code: null,
    signal: "SIGTERM",
  });
  expect(host.child.exitCode).toBeNull();
  expect(host.child.signalCode).toBeNull();
}

const releaseNotices = {
  settle: [],
  off: [{ type: "notice", message: "Coffee is off for this session.", level: "info" }],
  shutdown: [],
};
const python = "/usr/bin/python3";

describe("Native caffeinate ownership and signal delivery", () => {
  test.skipIf(process.platform !== "darwin")(
    "idle settle, explicit off and shutdown release successive macOS assertions without exiting the host",
    async (t) => {
      const scope = isolated(t);
      const host = mac(scope);
      const pids: Array<number> = [];
      for (const release of ["settle", "off", "shutdown"] as const) {
        const [hold] = await host.command("start");
        const pid = await assertMacHold(scope, hold, host.child.pid);
        pids.push(pid);
        const notices = await host.command(release);
        const expected = releaseNotices[release];
        await awaitRelease(host, notices, pid, expected);
        await assertReleased(scope, pid);
        await reenable(host, release);
      }
      expect(new Set(pids).size).toBe(3);
      await expect(host.command("timers")).resolves.toStrictEqual([
        {
          type: "timers",
          timers: [
            ["setInterval", 1000, false],
            ["clearInterval", null, false],
            ["setTimeout", 1000, false],
            ["setInterval", 1000, false],
            ["clearInterval", null, false],
            ["setTimeout", 1000, false],
            ["setInterval", 1000, false],
            ["clearInterval", null, false],
            ["setTimeout", 1000, false],
          ],
        },
      ]);
      host.child.stdin.end();
      await expect(host.closed).resolves.toStrictEqual({ code: 0, signal: null });
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "a kernel-watched hold and its assertions disappear after SIGKILL without shutdown",
    async (t) => {
      const scope = isolated(t);
      const host = mac(scope);
      const [hold] = await host.command("start");
      const pid = await assertMacHold(scope, hold, host.child.pid);
      const observer = scope.launch(python, [
        "-u",
        "-c",
        `
import select, sys
pid = int(sys.argv[1])
queue = select.kqueue()
queue.control([select.kevent(pid, filter=select.KQ_FILTER_PROC, flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT, fflags=select.KQ_NOTE_EXIT)], 0)
print('watching', flush=True)
events = queue.control(None, 1, 4)
assert events and events[0].ident == pid and events[0].fflags & select.KQ_NOTE_EXIT
queue.close()
print('exited', flush=True)
`,
        String(pid),
      ]);
      const output = lines(observer);
      await expect(output.next()).resolves.toBe("watching");
      expect(host.child.kill("SIGKILL")).toBe(true);
      await expect(host.closed).resolves.toStrictEqual({ code: null, signal: "SIGKILL" });
      await expect(output.next()).resolves.toBe("exited");
      await expect(observer.closed).resolves.toStrictEqual({ code: 0, signal: null });
      expect(existsSync(host.shutdownMarker)).toBe(false);
      await assertReleased(scope, pid);
    },
  );

  test("real exit status, TERM and KILL are forwarded for three inert children", async (t) => {
    const scope = isolated(t);
    const fixture = scope.file(
      "inert.mjs",
      `
const mode = process.argv[2];
if (mode === 'exit') process.exit(3);
if (mode === 'ignore') process.on('SIGTERM', () => {});
process.stdin.resume();
process.stdout.write('ready\\n');
`,
    );
    const outcomes = [];
    for (const mode of ["exit", "term", "ignore"]) {
      outcomes.push(await inert(scope, fixture, mode));
    }
    expect(outcomes).toStrictEqual([
      [{ _tag: "exited", code: 3, signal: null }],
      [{ _tag: "exited", code: null, signal: "SIGTERM" }],
      [{ _tag: "exited", code: null, signal: "SIGKILL" }],
    ]);
  });
});

async function reenable(host: ReturnType<typeof mac>, release: string) {
  if (release === "off") {
    await assertOn(host);
  }
}

async function inert(scope: Scope, fixture: string, mode: string) {
  const run = scope.launch(process.execPath, [fixture, mode]);
  const child = caffeinateSpawner(process.execPath, 50, () => run.child)([]);
  const notices: Array<CaffeinateNotice> = [];
  child.onNotice((notice) => {
    notices.push(notice);
  });
  const io = lines(run);
  if (mode !== "exit") {
    await assertReady(io);
    stopWithTimerCleanup(run, child);
  }
  await run.closed;
  return notices;
}

async function assertReady(io: ReturnType<typeof lines>) {
  await expect(io.next()).resolves.toBe("ready");
}

async function assertOn(host: ReturnType<typeof mac>) {
  await expect(host.command("settle")).resolves.toStrictEqual([]);
  await expect(host.command("on")).resolves.toStrictEqual([
    { type: "notice", message: "Coffee is on for this session.", level: "info" },
  ]);
}

function stopWithTimerCleanup(run: RunningChild, child: { stop: () => void }) {
  const schedule = globalThis.setTimeout;
  const handles: Array<NodeJS.Timeout> = [];
  run.cleanups.push(async () => {
    for (const handle of handles) {
      clearTimeout(handle);
    }
    run.child.removeAllListeners("error");
  });
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay) => {
    const handle = schedule(callback, delay);
    handles.push(handle);
    return handle;
  });
  try {
    child.stop();
  } finally {
    spy.mockRestore();
  }
}
