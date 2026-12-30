import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { TEXT } from "../../contract.ts";
import { turn } from "../fixtures/coordinator-host.ts";
import { deliveryDefects, expectedReportText, inputMarker } from "../fixtures/delivery-oracle.ts";
import type { Disposition, Inbox } from "../fixtures/delivery-oracle.ts";
import { differs } from "./run-observation.ts";
import { advance, answer, withBoard } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";
import { recordEnding } from "./settlement-case.ts";

type Receipt = Awaited<ReturnType<Board["send"]>>;
type Config = Parameters<typeof takenPartsCase>[0];
const fallback = { state: "failed", text: TEXT.failed(TEXT.childExited) } as const;

function unavailable(file: string, foreign: string, initial: "missing" | "foreign") {
  const original = readFileSync(file);
  rmSync(file);
  if (initial === "foreign") {
    writeFileSync(file, readFileSync(foreign));
  }
  return () => {
    writeFileSync(file, original);
  };
}

function sendSpec(receipt: Receipt, wait: boolean, from = "main") {
  return { ...receipt, wait, from, to: "A" };
}

async function setup(b: Board, { label, extra }: Config) {
  const first = sendSpec(await b.spawn("A"), false);
  await b.spawn("B", { wait: true });
  await b.spawn("Reporter", { wait: true });
  const reporter = await b.send("Reporter", false, "A");
  const outcome = answer(`incoming report ${label}`);
  const reportText = expectedReportText(b.agent("Reporter").conversation, "Reporter", outcome);
  const child = b.begin("A");
  assert(child !== undefined);
  const firstAnswer = answer(`first part ${label}`);
  const middleAnswer = answer(`middle part ${label}`);
  const finalAnswer = answer(`final part ${label}`);
  child.part(firstAnswer);
  const middle = sendSpec(await b.send("A", true), true);
  await b.end("Reporter", outcome);
  child.take();
  child.part(middleAnswer);
  const final = sendSpec(await b.send("A", false), false);
  const sibling = sendSpec(await b.send("A", false, "B"), false, "B");
  const tail = [final, sibling];
  for (const wait of extra) {
    tail.push(sendSpec(await b.send("A", wait, "B"), wait, "B"));
  }
  child.take();
  recordEnding(child, finalAnswer);
  const endings = new Map<string, Disposition>([
    [first.text, { part: "first", outcome: firstAnswer }],
    [middle.text, { part: "middle", outcome: middleAnswer }],
    ...tail.map(({ text }) => [text, { part: "last", outcome: finalAnswer }] as const),
  ]);
  return {
    child,
    sent: [first, middle, ...tail],
    endings,
    finalAnswer,
    report: { id: `report:${reporter.id}`, text: reportText },
  };
}

function scoreTaken(
  b: Board,
  { sent, endings, report, finalAnswer }: Awaited<ReturnType<typeof setup>>,
) {
  const sources = b.inboxes();
  const saved = b.f.saved();
  const inboxes = new Map<string, Inbox>(
    ["A", "B"].map((name) => {
      const source = sources.get(b.agent(name).conversation);
      assert(source !== undefined);
      return [
        name,
        {
          ...source,
          entries: source.entries.filter(({ id }) =>
            name === "A" ? id !== report.id : id?.startsWith("report:") === true,
          ),
        },
      ] as const;
    }),
  );
  const main = sources.get("main");
  assert(main !== undefined);
  inboxes.set("main", main);
  const [first, middle, ...later] = sent;
  const combined = b.inspect("A").map(({ id, text }) => inputMarker(text) ?? { id, text });
  return [
    ...deliveryDefects(
      sent.map((entry) => ({ ...entry, got: entry.observed.got })),
      endings,
      inboxes,
    ),
    ...differs("taken questions and reports together, exactly once", combined, [
      first?.text,
      middle?.text,
      report,
      ...later.map(({ text }) => text),
    ]),
    ...differs(
      "every waiter finishes",
      sent.filter(({ wait }) => wait).map(({ observed }) => observed.done),
      sent.filter(({ wait }) => wait).map(() => true),
    ),
    ...differs("no A successor replayed a taken input", b.counts("A").reserved, 1),
    ...differs("A's durable latest outcome", b.agent("A").latestOutcome, finalAnswer),
    ...differs(
      "all input obligations and reservations discharged",
      [saved.messages, saved.agents.map(({ run }) => run)],
      [[], [null, null, null]],
    ),
  ];
}

async function runTaken(b: Board, config: Config) {
  const ready = await setup(b, config);
  const file = b.agent("A").sessionFile;
  const restore =
    config.initial === "readable"
      ? undefined
      : unavailable(file, b.agent("B").sessionFile, config.initial);
  const reads: Array<string> = [];
  b.f.observeIO(undefined, (path, run) => {
    if (path === file && run === ready.child.input.bootstrap.run) {
      reads.push(run);
    }
  });
  b.f.rejectSaves(1);
  ready.child.exit();
  await turn();
  const before = [b.f.stats().rejected, reads.length, b.counts("A").reserved, b.f.deliver().length];
  restore?.();
  await advance(1010);
  const successor = b.run("A");
  if (successor?.live() === true) {
    await b.end("A", answer("unexpected successor answer"));
  }
  await b.end("B", answer("B drains its reports"));
  return [
    ...differs("an ending save failed after reading, without publishing", before, [1, 1, 1, 0]),
    ...differs(
      "retry only refreshes absent evidence",
      reads.length,
      config.initial === "readable" ? 1 : 2,
    ),
    ...scoreTaken(b, ready),
  ];
}

export async function takenPartsCase(config: {
  initial: "readable" | "missing" | "foreign";
  label: number;
  extra: ReadonlyArray<boolean>;
}) {
  return withBoard(async (b) => runTaken(b, config));
}

async function stillUnavailable(
  b: Board,
  initial: "missing" | "foreign",
  extra: ReadonlyArray<boolean>,
) {
  const first = await b.spawn("A", { wait: true });
  await b.spawn("B", { wait: true });
  const sent = [await b.send("A", true)];
  for (const wait of extra) {
    sent.push(await b.send("A", wait));
  }
  const child = b.begin("A");
  assert(child !== undefined);
  child.take();
  recordEnding(child, answer("unavailable terminal answer"));
  const file = b.agent("A").sessionFile;
  const restore = unavailable(file, b.agent("B").sessionFile, initial);
  const reads: Array<string> = [];
  b.f.observeIO(undefined, (path, run) => {
    if (path === file && run === child.input.bootstrap.run) {
      reads.push(run);
    }
  });
  b.f.rejectSaves(1);
  child.exit();
  await turn();
  const waiting = [first, ...sent.filter((_, index) => index === 0 || extra[index - 1] === true)];
  const before = [waiting.map(({ observed }) => observed.done), b.f.deliver()];
  await advance(1010);
  await turn();
  await b.end("B", answer("B finishes"));
  restore();
  const missing = TEXT.failed(TEXT.notStarted);
  const missingOutcome = { state: "failed", text: missing } as const;
  const expected = sent.map(({ id }, index) => ({
    id: `report:${id}`,
    text: expectedReportText(b.agent("A").conversation, "A", missingOutcome),
    wait: index === 0 || extra[index - 1] === true,
  }));
  return [
    ...differs("no waiter or report recipient hears a result before the retry", before, [
      waiting.map(() => false),
      [],
    ]),
    ...differs(
      "first save failed; still missing evidence read again",
      [b.f.stats().rejected, reads.length],
      [1, 2],
    ),
    ...differs("first waiter gets the transport fallback", first.observed.got, {
      error: fallback.text,
    }),
    ...differs(
      "queued callers get unavailable successor errors",
      sent.map(({ observed }, i) => (expected[i]?.wait === true ? observed.got : observed.done)),
      expected.map(({ wait }) => (wait ? { error: missing } : true)),
    ),
    ...differs(
      "non-waited queued reports have exact stable IDs and errors",
      b.f.deliver(),
      expected.flatMap(({ wait, id, text }) => (wait ? [] : [{ id, text }])),
    ),
    ...differs(
      "no successor took work from the unavailable transcript",
      [b.counts("A").started, b.counts("A").reserved, b.agent("A").run],
      [1, sent.length + 1, null],
    ),
    ...differs(
      "only original inputs remain",
      b.inspect("A").map(({ text }) => inputMarker(text)),
      [first, ...sent].map(({ text }) => text),
    ),
  ];
}

export async function unavailableRetryCase(
  initial: "missing" | "foreign",
  extra: ReadonlyArray<boolean>,
) {
  return withBoard(async (b) => stillUnavailable(b, initial, extra));
}
