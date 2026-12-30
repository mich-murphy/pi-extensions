import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { summarize } from "./audit.ts";
import { convert, replayModel } from "./convert.ts";
import { readHistory } from "./history.ts";
import type { History, HistoryEvent, HistoryRun } from "./history.ts";
import { replay } from "./replay.ts";

const base = {
  t: 0,
  ms: 0,
  siblings: 1,
  script: null,
  cut: false,
  answer: "background",
  agent: "a1",
} as const;
const spawn = {
  ...base,
  op: "spawn",
  type: "type1",
  background: true,
  model: false,
  thinking: false,
  maxTurns: null,
  inheritContext: false,
  promptChars: 3,
} satisfies HistoryEvent;
const run = {
  agent: "a1",
  start: 0,
  ms: 10,
  status: "completed",
  resultChars: 7,
  toolUses: 3,
} satisfies HistoryRun;
const history = (events: History["events"], runs: History["runs"]): History => ({
  session: 1,
  events,
  runs,
  notices: [],
  compactions: [],
  users: [],
});
const steer = { ...base, t: 5, op: "steer", messageChars: 2 } satisfies HistoryEvent;
const get = {
  ...base,
  op: "get",
  timeout: null,
  wait: false,
  verbose: false,
} satisfies HistoryEvent;
const resume = {
  ...spawn,
  t: 15,
  op: "resume",
  thinking: true,
  background: false,
} satisfies HistoryEvent;
const ask = { ...base, t: 3, op: "ask_parent", messageChars: 4 } satisfies HistoryEvent;
const notify = { ...ask, op: "notify_parent" } satisfies HistoryEvent;
const transcript = { ...base, op: "read_transcript" } satisfies HistoryEvent;
describe("converting redacted histories", () => {
  test("maps legacy actions into exact tool arguments and keeps an alias on resume", () => {
    const input = history(
      [
        { ...spawn, inheritContext: true, maxTurns: 10, model: true },
        ask,
        notify,
        steer,
        { ...get, t: 6, wait: true, timeout: 2, verbose: true },
        get,
        resume,
        transcript,
        { ...get, t: 30, wait: true, timeout: 2 },
      ],
      [run, { ...run, start: 15 }],
    );
    const [parsed] = readHistory(`${JSON.stringify(input)}\n`).sessions;
    expect.assert(parsed !== undefined);
    const plan = convert(parsed);
    expect(plan.steps.map(({ call, sender }) => [call, sender])).toStrictEqual([
      [
        {
          action: "spawn",
          args: {
            name: "replay-a1",
            task: "xxx",
            wait: false,
            context: "fork",
            model: replayModel,
          },
        },
        "main",
      ],
      [{ action: "answer", args: { name: "replay-a1" } }, "main"],
      [{ action: "send", args: { to: "main", message: "xxxx" } }, "replay-a1"],
      [{ action: "send", args: { to: "main", message: "xxxx" } }, "replay-a1"],
      [{ action: "send", args: { to: "replay-a1", message: "xx" } }, "main"],
      [{ action: "update", args: { name: "replay-a1", model: replayModel } }, "main"],
      [{ action: "send", args: { to: "replay-a1", message: "xxx", wait: true } }, "main"],
      [{ action: "answer", args: { name: "replay-a1" } }, "main"],
    ]);
    expect(plan.stats.dropped).toStrictEqual({
      timedWait: 2,
      turnLimit: 1,
      agentType: 1,
      transcript: 2,
      modelValue: 2,
    });
    expect(plan.stats.awaitReport).toBe(1);
  });

  test("uses the documented script-duration inference and late dispatch time", () => {
    const script = { ...spawn, script: 1, ms: 8000, callMs: 1000, cut: true, promptChars: null };
    const plan = convert(history([script], [{ ...run, start: 5000, ms: 500 }]));
    expect(plan.steps).toStrictEqual([
      {
        id: 0,
        at: 4500,
        sender: "main",
        call: {
          action: "spawn",
          args: { name: "replay-a1", task: "x", context: "fresh", wait: true },
        },
      },
    ]);
  });

  test("counts invalid JSON, malformed fields, missing fields, cut events, missing completions, and unmatched runs", () => {
    const input = {
      ...history([], []),
      events: [
        42,
        { op: "get" },
        { ...get, wait: "bad" },
        { ...spawn, cut: true },
        { ...spawn, agent: null, ms: null },
      ],
      runs: [run, { ...run, agent: "a2" }, { agent: "a1" }, "bad"],
      notices: [44],
    };
    const {
      records,
      sessions: [session],
    } = readHistory(`not JSON\n{}\n${JSON.stringify(input)}\n`);
    expect(summarize(`${JSON.stringify(input)}\n`)).toMatchObject({
      sessions: 1,
      runs: { recorded: 2 },
    });
    expect(records).toStrictEqual({
      sessions: { malformed: 1, incomplete: 1 },
      events: { malformed: 2, incomplete: 3 },
      runs: { malformed: 1, incomplete: 1 },
      markers: { malformed: 1, incomplete: 0 },
    });
    expect.assert(session !== undefined);
    expect(convert(session).stats).toMatchObject({
      unpairedStarts: 1,
      unpairedRuns: 1,
    });
  });
});

describe("replaying through the real coordinator", () => {
  test("delivers a steer, a note to main, a resume and a failure, and leaves nothing behind", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "subagents-replay-test-"));
    try {
      const events = [spawn, notify, steer, get, resume, { ...spawn, agent: "a2", t: 4 }];
      const runs = [
        run,
        { ...run, start: 15 },
        { ...run, agent: "a2", start: 4, status: "error" as const },
      ];
      await expect(replay(convert(history(events, runs)), scratch)).resolves.toMatchObject({
        peak: 2,
        runs: 3,
        extraRuns: 0,
        noSender: 0,
        defects: [],
      });
      await expect(readdir(scratch)).resolves.toStrictEqual([]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test.each([
    [
      1,
      1,
      [
        "invalid run: the 1-process limit refused 1 launches",
        "[replay:1]: scripted run did not launch",
      ],
    ],
    [2, 0, []],
  ] as const)(
    "reports refusals at a simulated process limit of %i",
    async (limit, capRefusals, defects) => {
      const scratch = await mkdtemp(join(tmpdir(), "subagents-replay-cap-"));
      try {
        const input = history([spawn, { ...spawn, agent: "a2" }], [run, { ...run, agent: "a2" }]);
        const result = await replay(convert(input), scratch, undefined, limit);
        expect(result.capRefusals).toBe(capRefusals);
        for (const defect of defects) {
          expect(result.defects).toContain(defect);
        }
        expect(result.defects.length > 0).toBe(capRefusals > 0);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ["stopped", 0],
    ["aborted", 1],
    ["error", 1],
  ] as const)(
    "scores a %s script with its own status and counts skipped calls separately",
    async (status, failureReports) => {
      const scratch = await mkdtemp(join(tmpdir(), "subagents-replay-test-"));
      try {
        const events = [spawn, { ...notify, t: -5 }, { ...steer, agent: "a2" }];
        await expect(
          replay(convert(history(events, [{ ...run, status }])), scratch),
        ).resolves.toMatchObject({
          sent: 1,
          runs: 1,
          noSender: 1,
          noTarget: 1,
          skipped: 2,
          skips: [
            { id: 1, action: "send", reason: "noSender" },
            { id: 2, action: "send", reason: "noTarget" },
          ],
          failureReports,
          defects: [],
        });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    },
  );
});
