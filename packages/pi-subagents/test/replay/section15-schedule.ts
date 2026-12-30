import { turn } from "../fixtures/coordinator-host.ts";
import { differs } from "./run-observation.ts";
import { answer, nextTimer } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";

export const scheduleKinds = [
  "stop",
  "archive",
  "restore",
  "reopen",
  "send",
  "timer",
  "failed-archive",
  "failed-reopen",
] as const;

export function restoreDefects(before: number, after: number) {
  return differs("Restore alone reserved no run", after, before);
}

async function restore(b: Board) {
  const before = b.counts("A").reserved;
  b.f.restore(b.agent("A").conversation);
  await turn();
  return restoreDefects(before, b.counts("A").reserved);
}

async function stop(b: Board, archive: boolean, failed = false) {
  b.f.rejectSaves(Number(failed));
  return differs("scheduled stop save result", await b.stop("A", "quiet", archive), !failed);
}

async function reopen(b: Board, failed: boolean) {
  b.f.rejectSaves(Number(failed));
  const ok = await b.f.reopen(false).then(
    () => true,
    () => false,
  );
  if (failed) {
    b.f.recover();
  }
  return differs("scheduled recovery save result", ok, !failed);
}

export async function runSchedule(
  b: Board,
  schedule: ReadonlyArray<(typeof scheduleKinds)[number]>,
  reports: ReadonlyArray<string>,
) {
  const read: Array<string> = [];
  const pending = [...reports];
  const defects: Array<string> = [];
  const counts: Record<string, number> = {};
  const actions = {
    stop: async () => stop(b, false),
    archive: async () => stop(b, true),
    restore: async () => restore(b),
    reopen: async () => reopen(b, false),
    timer: async () => {
      await nextTimer();
      return [];
    },
    "failed-archive": async () => stop(b, true, true),
    "failed-reopen": async () => reopen(b, true),
    async send() {
      const wake = await b.send("A");
      await b.end("A", answer("scheduled wake"));
      read.push(...pending.splice(0), wake.id);
      return differs(
        "scheduled wake takes held messages first",
        b
          .inspect("A")
          .slice(1)
          .map(({ id }) => id),
        read,
      );
    },
  };
  for (const event of schedule) {
    counts[`schedule:${event}`] = (counts[`schedule:${event}`] ?? 0) + 1;
    defects.push(...(await actions[event]()));
  }
  return { defects, counts, read, pending };
}
