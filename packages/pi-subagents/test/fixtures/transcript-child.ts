import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CHILD_RPC, RUN_ENTRY } from "../../contract.ts";
import type {
  ChildRun,
  RunInput,
  RunOutcome,
  StartChild,
  StartChildInput,
} from "../../contract.ts";

let sequence = 0;

export function transcriptChild(input: StartChildInput) {
  const exited = Promise.withResolvers<string | undefined>();
  const held: Array<RunInput> = [];
  const taken: Array<Array<string>> = [[]];
  const outcomes: Array<RunOutcome> = [];
  let model = input.agent.model;
  let live = true;
  let started = false;
  let leaf: string | null | undefined;
  const put = (entry: object) => {
    const file = input.agent.sessionFile;
    const parentId =
      leaf === undefined ? SessionManager.open(file, dirname(file)).getLeafId() : leaf;
    const id = `t${++sequence}`;
    leaf = id;
    appendFileSync(
      input.agent.sessionFile,
      `${JSON.stringify({ id, parentId, timestamp: "2026-12-28T00:00:00Z", ...entry })}\n`,
    );
  };
  const record = (data: object) => {
    put({ type: "custom", customType: RUN_ENTRY, data: { run: input.bootstrap.run, ...data } });
  };
  const exit = (reason?: string) => {
    live = false;
    exited.resolve(reason);
  };
  const child = {
    input,
    taken,
    outcomes,
    held,
    live: () => live,
    started: () => started,
    start() {
      if (live && !started) {
        started = true;
        record({ state: "started" });
        put({ type: "message", message: { role: "user", content: input.first, timestamp: 0 } });
        taken.at(-1)?.push(input.first);
      }
    },
    take() {
      for (const { id, text } of live && started ? held.splice(0) : []) {
        put({
          type: "custom_message",
          customType: CHILD_RPC.messageCommand,
          content: text,
          display: true,
          details: { id },
        });
        taken.at(-1)?.push(text);
      }
    },
    modelStep() {
      if (live && started) {
        put({
          type: "message",
          message: { role: "assistant", content: `model step: ${model.model}`, timestamp: 0 },
        });
      }
    },
    part(outcome: RunOutcome) {
      record({ state: "answered", outcome });
      outcomes.push(outcome);
      taken.push([]);
    },
    end(outcome: RunOutcome) {
      record({ state: "ended", outcome });
      outcomes.push(outcome);
      exit();
    },
    exit,
    run: {
      exited: exited.promise,
      steer(message: RunInput) {
        held.push(message);
      },
      async setModel(next) {
        await Promise.resolve();
        model = next;
      },
      async stop() {
        exit();
        await exited.promise;
      },
    } satisfies ChildRun,
  };
  return child;
}
export type TranscriptChild = ReturnType<typeof transcriptChild>;

export function transcriptChildren() {
  const runs: Array<TranscriptChild> = [];
  const start: StartChild = (input) => {
    const child = transcriptChild(input);
    runs.push(child);
    return child.run;
  };
  return { runs, start };
}
