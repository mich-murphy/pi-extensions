import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { RUN_ENTRY } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import {
  childBranch,
  childInputs,
  deliveryDefects,
  inputMarker,
  transcriptEntry,
  retainedBranch,
} from "../fixtures/delivery-oracle.ts";
import type { Disposition, Inbox, Received, Sent } from "../fixtures/delivery-oracle.ts";
import { stopMarker } from "./script.ts";

export type Launch = { first: string; outcome: RunOutcome };

const boundary = Schema.Struct({
  type: Schema.Literal("custom"),
  customType: Schema.Literal(RUN_ENTRY),
  data: Schema.Struct({
    state: Schema.Literals(["started", "answered", "ended"]),
    run: Schema.String,
  }),
});
const assistant = Schema.Struct({
  type: Schema.Literal("message"),
  message: Schema.Struct({
    role: Schema.Literal("assistant"),
    stopReason: Schema.String,
    errorMessage: Schema.optionalKey(Schema.String),
    content: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
  }),
});
const decodeBoundary = Schema.decodeUnknownOption(boundary);
const decodeAssistant = Schema.decodeUnknownOption(assistant);

type Part = {
  run: string;
  entries: Array<Received>;
  ended: boolean;
  answeredThrough: number;
  assistant?: typeof assistant.Type.message;
};
function partition(branch: ReadonlyArray<SessionEntry>) {
  const parts: Array<Part> = [];
  let current: Part | undefined;
  for (const entry of branch) {
    const event = decodeBoundary(entry);
    if (event._tag === "Some" && event.value.data.state === "started") {
      current = { run: event.value.data.run, entries: [], ended: false, answeredThrough: 0 };
      parts.push(current);
    } else if (current !== undefined && event._tag === "Some") {
      current.ended = event.value.data.state === "ended" && current.run === event.value.data.run;
      current = undefined;
    } else if (current !== undefined) {
      current.entries.push(...transcriptEntry(entry));
      const output = decodeAssistant(entry);
      if (output._tag === "Some") {
        current.assistant = output.value.message;
        current.answeredThrough = current.entries.length;
      }
    }
  }
  return parts;
}

function assistantMatches(outcome: RunOutcome, message: Part["assistant"]) {
  if (message === undefined) {
    return false;
  }
  const output = {
    answered: ["stop", message.content.map(({ text }) => text ?? "").join(""), outcome.text],
    stopped: ["aborted", message.errorMessage, stopMarker],
    failed: ["error", `Failed: child Pi request failed. ${message.errorMessage}`, outcome.text],
  };
  const [reason, actual, expected] = output[outcome.state];
  return message.stopReason === reason && actual === expected;
}

function scoreParts(
  parts: ReadonlyArray<Part>,
  launches: ReadonlyMap<string, Launch>,
  endings: Map<string, Disposition>,
  real: boolean,
) {
  return parts.flatMap(({ run, entries, ended, answeredThrough, assistant: output }) => {
    const expected = launches.get(run);
    if (expected === undefined) {
      return ["transcript started an unknown run"];
    }
    const inputs = entries.flatMap(({ text }) => inputMarker(text) ?? []);
    if (!ended || inputs[0] !== expected.first) {
      return [`${expected.first}: missing run ending or first input`];
    }
    const answeredCount = real ? answeredThrough : entries.length;
    for (const { text } of entries.slice(0, answeredCount)) {
      const id = inputMarker(text);
      if (id !== undefined) {
        endings.set(id, { part: run, outcome: expected.outcome });
      }
    }
    return [
      ...entries.slice(answeredCount).flatMap(({ text }) => {
        const id = inputMarker(text);
        return id === undefined ? [] : [`${id}: no subsequent assistant response in its run`];
      }),
      ...(real && !assistantMatches(expected.outcome, output)
        ? [`${expected.first}: assistant output differed from script`]
        : []),
    ];
  });
}

export function scoreReplay(
  sent: ReadonlyArray<Sent>,
  launches: ReadonlyMap<string, Launch>,
  agents: ReadonlyArray<{ name: string; conversation: string; sessionFile: string }>,
  main: { conversation: string; entries: ReadonlyArray<SessionEntry>; leaf: string | null },
  real: boolean,
) {
  const inboxes = new Map<string, Inbox>([
    [
      "main",
      {
        ...main,
        entries: retainedBranch(main.entries, main.leaf).flatMap((entry) => transcriptEntry(entry)),
      },
    ],
  ]);
  const endings = new Map<string, Disposition>();
  const parts = agents.flatMap(({ name, conversation, sessionFile }) => {
    const branch = childBranch(sessionFile);
    inboxes.set(name, { conversation, entries: childInputs(branch) });
    return partition(branch);
  });
  const started = new Set(parts.map(({ run }) => run));
  const missing = [...launches].flatMap(([run, { first }]) =>
    started.has(run) ? [] : [`${first}: no transcript run`],
  );
  const defects = [
    ...missing,
    ...scoreParts(parts, launches, endings, real),
    ...deliveryDefects(sent, endings, inboxes),
  ];
  const unread = sent.filter(
    ({ to, text }) =>
      to !== "main" &&
      inboxes.get(to)?.entries.some((entry) => inputMarker(entry.text) === text) !== true,
  );
  return {
    unread: unread.length,
    unreadWaits: unread.filter(({ wait }) => wait).length,
    unreadScriptAnswers: unread.filter(({ wait, got }) => wait && got !== undefined).length,
    failureReports: (inboxes.get("main")?.entries ?? []).filter(({ text }) =>
      /^<sender .* outcome="failed"\/>\n/u.test(text),
    ).length,
    defects,
  };
}
