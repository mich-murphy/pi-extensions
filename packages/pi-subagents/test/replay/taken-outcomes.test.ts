import assert from "node:assert/strict";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Hegel } from "@hegeldev/hegel";
import { integers } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings.ts";
import { RUN_ENTRY, TEXT } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import { turn } from "../fixtures/coordinator-host.ts";
import { deliveryDefects, savedQuestionDefects } from "../fixtures/delivery-oracle.ts";
import type { Sent } from "../fixtures/delivery-oracle.ts";
import type { TranscriptChild } from "../fixtures/transcript-child.ts";
import { differs } from "./run-observation.ts";
import { answer, withBoard } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";
import { lifecycleModel, recordEnding } from "./settlement-case.ts";

const stopped = { state: "stopped", text: TEXT.userStopped } as const;
const provider = { state: "stopped", cause: "provider", text: TEXT.providerAborted } as const;
const failed = { state: "failed", text: "Failed: synthetic provider failure." } as const;

type End = (b: Board) => Promise<void>;
const cases: ReadonlyArray<readonly [string, RunOutcome, End, boolean]> = [
  [
    "person's Stop groups by sender",
    stopped,
    async (b) => {
      assert(await b.stop("A", "user"));
    },
    false,
  ],
  [
    "quiet Stop silences every report",
    stopped,
    async (b) => {
      assert(await b.stop("A"));
    },
    true,
  ],
  ["provider abort reports per question", provider, async (b) => b.end("A", provider), false],
  ["failure reports per question", failed, async (b) => b.end("A", failed), false],
];

async function takenOutcomes(b: Board, outcome: RunOutcome, end: End, quiet: boolean) {
  const first = await b.spawn("A", { wait: true });
  await b.spawn("B", { wait: true });
  await b.spawn("C", { wait: true });
  b.begin("B");
  b.begin("C");
  const to = b.agent("A").conversation;
  const senders = ["main", "B", "main", "C", "B", "C"];
  const initial: Sent = { text: first.text, id: first.id, wait: true, from: "main", to };
  const sent: Array<Sent> = [initial];
  for (const sender of senders) {
    const receipt = await b.send("A", false, sender === "main" ? undefined : sender);
    const from = sender === "main" ? sender : b.agent(sender).conversation;
    sent.push({ text: receipt.text, id: receipt.id, from, to, wait: false });
  }
  const child = b.begin("A");
  assert(child !== undefined);
  child.take();
  await end(b);
  await turn();
  b.run("B")?.take();
  b.run("C")?.take();
  await turn();
  const inboxes = b.inboxes();
  for (const name of ["B", "C"]) {
    const conversation = b.agent(name).conversation;
    const inbox = inboxes.get(conversation);
    assert(inbox !== undefined);
    inboxes.set(conversation, {
      ...inbox,
      entries: inbox.entries.filter(({ id }) => id?.startsWith("report:") === true),
    });
  }
  const endings = new Map(
    sent.map(({ text }) => [
      text,
      { part: "one", outcome, ...(quiet && { quiet: true as const }) },
    ]),
  );
  return {
    defects: deliveryDefects(
      [{ ...initial, got: first.observed.got }, ...sent.slice(1)],
      endings,
      inboxes,
    ),
    latest: b.agent("A").latestOutcome,
    run: b.agent("A").run,
  };
}

describe("taken questions at the end of a run", () => {
  test.each(cases)("%s", async (_name, outcome, end, quiet) => {
    await expect(
      withBoard(async (b) => takenOutcomes(b, outcome, end, quiet)),
    ).resolves.toStrictEqual({
      defects: [],
      latest: outcome,
      run: null,
    });
  });
});

const gapEndings = ["exit", "stop", "archive", "reopen"] as const;
type GapEnding = (typeof gapEndings)[number];

async function endWithGap(b: Board, child: TranscriptChild, ending: GapEnding) {
  switch (ending) {
    case "exit": {
      child.exit();
      break;
    }
    case "stop": {
      assert(await b.stop("A"));
      break;
    }
    case "archive": {
      assert(await b.stop("A", "quiet", true));
      break;
    }
    case "reopen": {
      await b.f.reopen(false);
      break;
    }
  }
  await turn();
}

async function failureWithoutFirstInput(b: Board, ending: GapEnding, label: number) {
  const first = await b.spawn("A");
  const second = await b.send("A");
  const child = b.run("A");
  assert(child !== undefined);
  const { agent, bootstrap } = child.input;
  const sent: Array<Sent> = [first, second].map(({ text, id }) => ({
    text,
    id,
    from: "main",
    to: agent.conversation,
    wait: false,
  }));
  SessionManager.open(agent.sessionFile, dirname(agent.sessionFile)).appendCustomEntry(RUN_ENTRY, {
    state: "started",
    run: bootstrap.run,
  });
  const outcome = { state: "failed", text: `Failed: recorded helper failure ${label}` } as const;
  recordEnding(child, outcome);
  await endWithGap(b, child, ending);
  const latest = b.agent("A").latestOutcome;
  const model = lifecycleModel(sent, false);
  model.finish(
    {
      part: "first",
      archive: ending === "archive",
      stop: ending === "stop",
      closed: ending === "reopen",
    },
    new Map([[first.text, { part: "first", outcome, unread: true }]]),
  );
  if (ending === "exit") {
    const next = answer(`successor answer ${label}`);
    model.finish({ part: "second" }, new Map([[second.text, { part: "second", outcome: next }]]));
    if (b.run("A")?.live() === true) {
      await b.end("A", next);
    }
  }
  const inboxes = b.inboxes();
  const owed = new Map(b.f.saved().messages.map((message) => [message.id, message]));
  return [
    ...differs("recorded failure is the original run’s latest outcome", latest, outcome),
    ...differs(
      "only an ordinary exit starts the second question",
      b.counts("A").reserved,
      ending === "exit" ? 2 : 1,
    ),
    ...deliveryDefects(sent, model.endings, inboxes),
    ...savedQuestionDefects(sent, model.endings, owed, inboxes),
  ];
}

describe("recorded failure without the first input", () => {
  test.each(gapEndings)("belongs only to the first question after %s", async (ending) => {
    await new Hegel(async (tc) => {
      const label = tc.draw(integers({ minValue: 1, maxValue: 999 }));
      assert.deepEqual(
        await withBoard(async (b) => failureWithoutFirstInput(b, ending, label)),
        [],
      );
    })
      .settings(propertySettings(12))
      .run();
  });
});
