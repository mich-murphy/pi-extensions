import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import { vi } from "vitest";
import { childSessions } from "../../child-session.ts";
import { SAVED_STATE } from "../../contract.ts";
import type { StartChild } from "../../contract.ts";
import { openStore, stateFile } from "../../state.ts";
import type { State } from "./coordinator-host.ts";
import { host, state } from "./coordinator-host.ts";
import { transcriptChild } from "./transcript-child.ts";
import type { TranscriptChild } from "./transcript-child.ts";

const allowWrite = () => false;

export function storeFixture() {
  let beforeStat: ((path: string) => void) | undefined;
  let reject: (content: string) => boolean = allowWrite;
  const open: typeof openStore = (file, owner, lost) =>
    openStore(file, owner, lost, {
      lock(path, _lost, isOurs) {
        const folder = `${path}.lock`;
        try {
          mkdirSync(folder);
        } catch (error) {
          throw Object.assign(new Error("held", { cause: error }), { code: "ELOCKED" });
        }
        return () => {
          if (isOurs()) {
            rmSync(folder, { recursive: true, force: true });
          }
        };
      },
      stat(path) {
        beforeStat?.(path);
        return statSync(path, { throwIfNoEntry: false });
      },
      write(path, content) {
        if (reject(content)) {
          throw new Error("ENOSPC synthetic failure");
        }
        writeFileSync(path, content);
      },
    });
  return {
    open,
    inspectStat: (inspect?: (path: string) => void) => {
      beforeStat = inspect;
    },
    expire(file: string) {
      rmSync(`${file}.lock`, { recursive: true, force: true });
    },
    failSaves(rule: (content: string) => boolean) {
      reject = rule;
    },
  };
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const quitting = { reason: "quit" };
export const transcriptText = (run: TranscriptChild) =>
  readFileSync(run.input.agent.sessionFile, "utf8");

export function fixture(transport?: StartChild) {
  const dir = mkdtempSync(join(tmpdir(), "subagents-run-store-"));
  const s = { ...state("run-store"), file: join(dir, "parent.jsonl") };
  const saved = stateFile(s.file, s.owner);
  const disk = storeFixture();
  const runs: Array<TranscriptChild & { hold: () => void; ungate: () => void }> = [];
  const parents: Array<Awaited<ReturnType<typeof host>>> = [];
  const start: StartChild = (input) => {
    const run = transcriptChild(input);
    const stopGate = Promise.withResolvers<undefined>();
    let gate: Promise<undefined> | undefined;
    runs.push({
      ...run,
      hold: () => {
        gate = stopGate.promise;
      },
      ungate: () => {
        gate = undefined;
        stopGate.resolve(undefined);
      },
    });
    return {
      ...run.run,
      async stop() {
        await gate;
        await run.run.stop();
      },
    };
  };
  const at = async (i: number) =>
    vi.waitFor(() => {
      const run = runs[i];
      expectRun(run);
      return run;
    });
  async function open(reason = "startup", same: State = s, ui?: Parameters<typeof host>[2]) {
    if (reason !== "reload") {
      same.reloading = undefined;
    }
    const parent = await host(
      same,
      {
        start: transport ?? start,
        sessions: childSessions,
        openStore: disk.open,
      },
      ui,
    );
    parents.push(parent);
    await parent.emit("session_start", { reason });
    return parent;
  }
  async function crash(same?: State) {
    disk.expire(saved);
    return open("resume", same ?? { ...s, idle: true, entries: structuredClone(s.entries) });
  }
  return {
    s,
    at,
    open,
    crash,
    runs,
    saved,
    expire() {
      disk.expire(saved);
    },
    failSaves(rule: (content: string) => boolean) {
      disk.failSaves(rule);
    },
    inspectStat: disk.inspectStat,
    read: () => decode(readFileSync(saved, "utf8")),
    async close() {
      disk.failSaves(() => false);
      for (const run of runs) {
        run.ungate();
        run.exit();
      }
      for (const parent of parents.toReversed()) {
        await parent.emit("session_shutdown", quitting);
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function expectRun<T>(run: T | undefined): asserts run is T {
  if (run === undefined) {
    throw new Error("Expected child to start");
  }
}
