import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { join } from "node:path";
import { env, execPath } from "node:process";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { resourcePathId } from "../resource-path.ts";
import { ToggleStateFile } from "../state.ts";
import { workspace, writeFile } from "./support/files.ts";

const worker = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { createJiti } from ${JSON.stringify(import.meta.resolve("jiti"))};
const { argv: [modulePath, statePath, ...paths], gate } = workerData;
const rename = fs.renameSync;
let held = false;
fs.renameSync = (from, to) => {
  if (to === statePath && !held) {
    held = true;
    parentPort.postMessage("locked");
    Atomics.wait(gate, 0, 0);
  }
  return rename(from, to);
};
syncBuiltinESMExports();
try {
  const { ToggleStateFile } = await createJiti(modulePath).import(modulePath);
  const file = new ToggleStateFile(statePath);
  parentPort.postMessage("ready");
  for (const [index, path] of paths.entries()) {
    const result = file.set(path, "disabled");
    if (result._tag !== "Success") throw result.failure;
    if (index === 0) {
      parentPort.postMessage("committed");
      Atomics.wait(gate, 0, 1);
    }
  }
} finally {
  fs.renameSync = rename;
  syncBuiltinESMExports();
}
parentPort.postMessage("saved");
`;

const relay = `
import { Worker } from "node:worker_threads";
import { stdin, stdout } from "node:process";
const gate = new Int32Array(new SharedArrayBuffer(4));
const writer = new Worker(new URL("data:text/javascript," + encodeURIComponent(${JSON.stringify(worker)})), {
  workerData: { argv: process.argv.slice(1), gate },
});
writer.on("message", (row) => stdout.write(row + "\\n"));
writer.once("exit", () => stdin.destroy());
function proceed(phase) {
  Atomics.store(gate, 0, phase);
  Atomics.notify(gate, 0);
}
stdin.once("data", () => proceed(1));
stdin.once("end", () => proceed(2));
stdin.resume();
`;

function resources(cwd: string, writer: string): Array<string> {
  return Array.from({ length: 100 }, (_, i) =>
    writeFile(join(cwd, `${writer}-${i}.md`), "Exists.\n"),
  );
}

function watchSaves(stream: Readable) {
  const phases = {
    ready: Promise.withResolvers<string>(),
    locked: Promise.withResolvers<string>(),
    committed: Promise.withResolvers<string>(),
  };
  let stdout = "";
  stream.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
    for (const [phase, event] of Object.entries(phases)) {
      if (stdout.includes(`${phase}\n`)) {
        event.resolve(phase);
      }
    }
  });
  return { phases, output: () => stdout };
}

const startupMs = 12_000;
const savePhaseMs = 4000;
const saveTestMs = startupMs + 4 * savePhaseMs;

async function within<T>(
  result: Promise<T>,
  phase: string,
  milliseconds = savePhaseMs,
): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const listener = addAbortListener(AbortSignal.timeout(milliseconds), () => {
    timeout.reject(new Error(`Save worker did not finish ${phase} within ${milliseconds} ms`));
  });
  try {
    return await Promise.race([result, timeout.promise]);
  } finally {
    listener[Symbol.dispose]();
  }
}

function stopIfRunning(child: ReturnType<typeof spawn>): void {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
}

describe("Concurrent pi-skills saves", () => {
  test(
    "a blocked save can be retried after the first commit without losing any of the 200 choices",
    { timeout: saveTestMs },
    async () => {
      using w = workspace();
      const state = writeFile(
        join(w.agentDir, "pi-skills.json"),
        '{"version":7,"files":{},"repositories":{}}\n',
      );
      const parentPaths = resources(w.cwd, "parent");
      const childPaths = resources(w.cwd, "child");
      const store = new ToggleStateFile(state);
      const probe = resourcePathId(`${w.cwd}/parent-0.md`, w.cwd);
      const child = spawn(
        execPath,
        [
          "--input-type=module",
          "-e",
          relay,
          fileURLToPath(new URL("../state.ts", import.meta.url)),
          state,
          ...childPaths,
        ],
        {
          env: { ...env, TMPDIR: w.root },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const exited = Promise.withResolvers<[number | null, NodeJS.Signals | null]>();
      child.once("close", (code, signal) => {
        exited.resolve([code, signal]);
      });
      child.on("error", () => {
        child.stdin.destroy();
      });
      child.stdin.on("error", () => {
        child.stdin.destroy();
      });
      const stderr = text(child.stderr);
      const monitor = watchSaves(child.stdout);
      try {
        const { ready, locked, committed } = monitor.phases;
        await expect(
          within(Promise.race([ready.promise, exited.promise]), "startup", startupMs),
        ).resolves.toBe("ready");
        await expect(
          within(Promise.race([locked.promise, exited.promise]), "acquiring the lock"),
        ).resolves.toBe("locked");
        const busy = store.set(probe, "disabled");
        expect(busy).toMatchObject({
          _tag: "Failure",
          failure: { operation: "update", code: "ELOCKED" },
        });
        expect(Result.getOrThrow(store.load()).files).toStrictEqual(new Map());

        child.stdin.write("!");
        await expect(
          within(Promise.race([committed.promise, exited.promise]), "the first commit"),
        ).resolves.toBe("committed");
        for (const path of parentPaths) {
          expect(store.set(resourcePathId(path, w.cwd), "disabled")._tag).toBe("Success");
        }
        child.stdin.end();
        await within(exited.promise, "the remaining saves");
      } finally {
        stopIfRunning(child);
        await exited.promise;
      }
      const [code, signal] = await exited.promise;
      const errors = await stderr;
      expect({ code, signal, errors }).toMatchObject({ code: 0, signal: null });
      expect(monitor.output()).toBe("ready\nlocked\ncommitted\nsaved\n");
      const expected = new Map<string, string>();
      for (let i = 0; i < 100; i++) {
        expected.set(`${w.cwd}/child-${i}.md`, "disabled");
        expected.set(`${w.cwd}/parent-${i}.md`, "disabled");
      }
      expect(Result.getOrThrow(new ToggleStateFile(state).load())).toStrictEqual({
        files: expected,
        repositories: new Map(),
      });
    },
  );
});
