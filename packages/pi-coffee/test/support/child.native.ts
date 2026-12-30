import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { on } from "node:events";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "vitest";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));

export type RunningChild = {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  cleanups: Array<() => Promise<void>>;
};

async function exited(child: ChildProcessWithoutNullStreams): RunningChild["closed"] {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      child.off("error", reject);
      resolve({ code, signal });
    });
  });
}

export function isolated(t: TestContext) {
  const root = mkdtempSync(join(repo, ".coffee-test-"));
  const running: Array<RunningChild> = [];
  const file = (name: string, content: string, mode?: number) => {
    const path = join(root, name);
    writeFileSync(path, content, { mode });
    return path;
  };
  function launch(command: string, args: ReadonlyArray<string>, settings?: string): RunningChild {
    const home = mkdtempSync(join(root, "home-"));
    const agent = join(home, "agent");
    mkdirSync(agent);
    if (settings !== undefined) {
      writeFileSync(join(agent, "settings.json"), settings);
    }
    const child = spawn(command, args, {
      cwd: home,
      env: {
        HOME: home,
        PI_CODING_AGENT_DIR: agent,
        XDG_CONFIG_HOME: home,
        TMPDIR: home,
        PATH: "/usr/bin:/bin",
        PI_OFFLINE: "1",
        LANG: "en_US.UTF-8",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = exited(child);
    void closed.catch(() => undefined);
    const run = { child, closed, cleanups: [] };
    running.push(run);
    return run;
  }
  t.onTestFinished(async () => {
    try {
      for (const { child, closed, cleanups } of running.toReversed()) {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await closed.catch(() => undefined);
        for (const cleanup of cleanups) {
          await cleanup();
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  return { file, launch };
}

async function* newlineDelimited(chunks: AsyncIterable<ReadonlyArray<unknown>>) {
  let pending = "";
  for await (const [chunk] of chunks) {
    if (typeof chunk !== "string") {
      throw new TypeError("Expected UTF-8 process output");
    }
    const parts = (pending + chunk).split("\n");
    pending = parts.pop() ?? "";
    yield* parts;
  }
  if (pending !== "") {
    yield pending;
  }
}

export function lines({ child, cleanups }: RunningChild) {
  const chunks = on(child.stdout.setEncoding("utf8"), "data", { close: ["end", "close"] });
  const iterator = newlineDelimited(chunks);
  let stderr = "";
  const collect = (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000);
  };
  child.stderr.setEncoding("utf8").on("data", collect);
  cleanups.push(async () => {
    child.stderr.off("data", collect);
    await iterator.return(undefined);
    await chunks.return?.();
  });
  return {
    next: async () => {
      const { value, done } = await iterator.next();
      if (done === true) {
        throw new Error(`Child output ended: ${stderr}`);
      }
      return value;
    },
    send: (line: string) => {
      child.stdin.write(`${line}\n`);
    },
  };
}

export type Frame = object & { type: string };
export function parseFrame(line: string): Frame {
  const decoded: unknown = JSON.parse(line);
  if (
    typeof decoded !== "object" ||
    decoded === null ||
    !("type" in decoded) ||
    typeof decoded.type !== "string"
  ) {
    throw new Error("Expected a process frame with a type");
  }
  return { ...decoded, type: decoded.type };
}

export const coffeeIndex = fileURLToPath(new URL("../../index.ts", import.meta.url));

export const trackCoffee = `
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const write = process.stdout.write.bind(process.stdout);
export const send = (event) => write(JSON.stringify(event) + '\\n');
const rawSpawn = cp.spawn;
let nextPid = 9000;
cp.spawn = (file, args, options) => {
  if (file !== '/usr/bin/caffeinate') {
    return rawSpawn(file, args, options);
  }
  if (args.join(' ') !== '-i -s -w ' + process.pid || options.stdio !== 'ignore') {
    throw new Error('Unexpected caffeinate invocation');
  }
  let child;
  if (process.platform === 'darwin') {
    child = rawSpawn(file, args, options);
  } else {
    child = new cp.ChildProcess();
    child.pid = ++nextPid;
    child.unref = () => {};
    child.kill = (signal) => {
      child.signalCode = signal;
      queueMicrotask(() => child.emit('exit', null, signal));
      return true;
    };
  }
  send({type: 'hold', pid: child.pid, file, args});
  child.once('exit', (code, signal) => send({type: 'released', pid: child.pid, code, signal}));
  return child;
};
syncBuiltinESMExports();
`;
