import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { CHILD_RPC, RUN_ENTRY } from "../../contract.ts";
import { REPORT_TYPE } from "../../view.ts";
import { scoreReplay } from "./score.ts";

const first = { text: "[replay:1]", from: "main", to: "A", wait: false, id: "q1" };
const second = { ...first, text: "[replay:2]", id: "q2" };
const outcome = { state: "answered", text: "[run:1]" } as const;
const envelope = '<sender kind="conversation" conversation="main" name="main"/>\n';
const notice = {
  type: "custom_message",
  customType: REPORT_TYPE,
  content: `<sender kind="subagent" conversation="a" name="A" outcome="answered"/>\n${outcome.text}`,
  details: { id: "report:q1" },
  id: "m1",
  parentId: null,
  display: true,
  timestamp: "2026-12-28T00:00:00Z",
} as const;
const begin = { type: "custom", customType: RUN_ENTRY, data: { state: "started", run: "r" } };
const end = { ...begin, data: { state: "ended", run: "r" } };
const task = { type: "message", message: { role: "user", content: envelope + first.text } };
const steer = {
  type: "custom_message",
  customType: CHILD_RPC.messageCommand,
  content: envelope + second.text,
  details: { id: second.id },
};
const answer = {
  type: "message",
  message: { role: "assistant", content: [{ text: outcome.text }], stopReason: "stop" },
};
const parent = { conversation: "main", entries: [notice], leaf: notice.id };

async function observe(
  drafts: ReadonlyArray<object>,
  real: boolean,
  main: {
    conversation: string;
    entries: ReadonlyArray<SessionEntry>;
    leaf: string | null;
  } = parent,
) {
  const dir = await mkdtemp(join(tmpdir(), "replay-score-"));
  try {
    const file = join(dir, "a.jsonl");
    const header = {
      type: "session",
      id: "a",
      version: CURRENT_SESSION_VERSION,
      timestamp: notice.timestamp,
      cwd: dir,
    };
    const entries = drafts.map((draft, index) => ({
      id: `c${index}`,
      parentId: index === 0 ? null : `c${index - 1}`,
      timestamp: notice.timestamp,
      ...draft,
    }));
    await writeFile(
      file,
      [header, ...entries]
        .map((row) => JSON.stringify(row))
        .join("\n")
        .concat("\n"),
    );
    return scoreReplay(
      [first, second],
      new Map([["r", { first: first.text, outcome }]]),
      [{ name: "A", conversation: "a", sessionFile: file }],
      main,
      real,
    ).defects;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("retained replay transcripts", () => {
  test("a steer before the final assistant response can be answered by it", async () => {
    await expect(observe([begin, task, steer, answer, end], true)).resolves.toStrictEqual([]);
  });

  test("a steer after the final assistant response gets no credit for it", async () => {
    await expect(observe([begin, task, answer, steer, end], true)).resolves.toStrictEqual([
      "[replay:2]: no subsequent assistant response in its run",
      "[replay:2]: no terminal disposition",
    ]);
  });

  test("a simulated delivery is visible on the retained child branch", async () => {
    await expect(observe([begin, task, steer, end], false)).resolves.toStrictEqual([]);
  });

  test("a simulated delivery on an abandoned child branch is lost", async () => {
    await expect(
      observe([begin, task, steer, { ...end, parentId: "c1" }], false),
    ).resolves.toStrictEqual([
      "A: input order/count expected [replay:1],[replay:2]; got [replay:1]",
      "[replay:2]: no terminal disposition",
    ]);
  });

  test("a report on an abandoned main branch is lost", async () => {
    const gone = { ...notice, id: "m2", customType: "other" };
    await expect(
      observe([begin, task, steer, end], false, {
        ...parent,
        entries: [notice, gone],
        leaf: gone.id,
      }),
    ).resolves.toStrictEqual(["[replay:1]: missing exact answered report from A to main"]);
  });
});
