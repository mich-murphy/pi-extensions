import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { CHILD_RPC, RUN_ENTRY, TEXT } from "../../contract.ts";
import type { Endpoint, OwedMessage, RunInput, RunOutcome } from "../../contract.ts";
import { REPORT_TYPE } from "../../view.ts";

export type Sent = {
  text: string;
  from: string;
  to: string;
  wait: boolean;
  body?: string;
  id?: string | undefined;
  ok?: boolean;
  got?: unknown;
  cancelled?: boolean;
  reply?: boolean;
  task?: OwedMessage["task"];
};
export type Ending = {
  part: string;
  outcome: RunOutcome;
  unread?: true;
  quiet?: true;
};
export type Disposition = Ending | "held" | "withdrawn";
export type SettlementFacts = {
  part: string;
  established?: Ending;
  archive?: boolean;
  stop?: boolean;
  held?: boolean;
  closed?: boolean;
  onceEnded?: boolean;
};

export function settleQuestion(facts: SettlementFacts): {
  row: 1 | 2 | 3 | 4 | 5 | 6;
  disposition?: Disposition;
} {
  const { part } = facts;
  if (facts.established !== undefined) {
    return { row: 1, disposition: facts.established };
  }
  if (facts.archive === true) {
    return { row: 2, disposition: "withdrawn" };
  }
  if (facts.held === true || facts.stop === true) {
    return { row: 3, disposition: "held" };
  }
  if (facts.closed === true) {
    return {
      row: 4,
      disposition: { part, unread: true, outcome: { state: "failed", text: TEXT.interrupted } },
    };
  }
  if (facts.onceEnded === true) {
    return {
      row: 5,
      disposition: {
        part,
        unread: true,
        outcome: {
          state: "failed",
          text: "Failed: the subagent finished its one-time task and was archived before reading this message.",
        },
      },
    };
  }
  return { row: 6 };
}

export type Received = { id?: string; text: string; user?: true; first?: true };
export type Inbox = { conversation: string; name?: string; entries: ReadonlyArray<Received> };

const entry = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("custom_message"),
    customType: Schema.Literals([CHILD_RPC.messageCommand, REPORT_TYPE]),
    content: Schema.String,
    details: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  }),
  Schema.Struct({
    type: Schema.Literal("message"),
    message: Schema.Struct({
      role: Schema.Literal("user"),
      content: Schema.Union([
        Schema.String,
        Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
      ]),
    }),
  }),
]);
const decode = Schema.decodeUnknownOption(entry);

function normalize(row: typeof entry.Type): Received {
  if (row.type === "custom_message") {
    return { text: row.content, ...(row.details === undefined ? null : { id: row.details.id }) };
  }
  const { content } = row.message;
  return {
    user: true,
    text: typeof content === "string" ? content : content.map(({ text }) => text ?? "").join(""),
  };
}

export const transcriptEntry = (raw: unknown) => {
  const row = decode(raw);
  return row._tag === "Some" ? [normalize(row.value)] : [];
};
export function retainedBranch<T extends { id: string; parentId: string | null }>(
  entries: ReadonlyArray<T>,
  leaf: string | null,
) {
  const byId = new Map(entries.map((item) => [item.id, item]));
  const branch: Array<T> = [];
  let id = leaf;
  while (id !== null) {
    const item = byId.get(id);
    if (item === undefined) {
      throw new Error("broken fixture branch");
    }
    branch.push(item);
    byId.delete(id);
    id = item.parentId;
  }
  return branch.toReversed();
}

export const childBranch = (file: string) => SessionManager.open(file, dirname(file)).getBranch();

export function childInputs(branch: ReturnType<typeof childBranch>) {
  let first = false;
  return branch.flatMap((item) => {
    if (item.type === "custom" && item.customType === RUN_ENTRY) {
      first = Schema.is(Schema.Struct({ state: Schema.Literal("started") }))(item.data);
    }
    return transcriptEntry(item).map((received): Received => {
      if (first && received.user === true) {
        first = false;
        return { ...received, first: true };
      }
      return received;
    });
  });
}

export const inputMarker = (text: string) =>
  /^(?:<sender kind="conversation"[^\n]*\/>\n)?(?<marker>Q#\d+;|\[replay:\d+\])/u.exec(text)?.groups
    ?.marker;

const report = ({ id, text }: Received) =>
  id?.startsWith("report:") === true || text.startsWith('<sender kind="subagent"');
const delivered = (ending: Disposition | undefined) =>
  ending !== "held" && ending !== "withdrawn" && ending?.unread !== true;

function inputDefects(
  name: string,
  sent: ReadonlyArray<Sent>,
  entries: ReadonlyArray<Received>,
  endings: ReadonlyMap<string, Disposition>,
  inboxes: ReadonlyMap<string, Inbox>,
) {
  const expected = sent.filter(({ ok, text }) => ok !== false && delivered(endings.get(text)));
  const actual = entries.filter(({ text }) => inputMarker(text) !== undefined);
  const markers = actual.map(({ text }) => inputMarker(text));
  const defects = [];
  if (
    !isDeepStrictEqual(
      markers,
      expected.map(({ text }) => text),
    )
  ) {
    defects.push(
      `${name}: input order/count expected ${expected.map(({ text }) => text).join(",")}; got ${markers.join(",")}`,
    );
  }
  const byMarker = new Map(expected.map((message) => [message.text, message]));
  for (const item of actual) {
    const message = byMarker.get(inputMarker(item.text) ?? "");
    if (message !== undefined && !exactInput(item, message, inboxes)) {
      defects.push(`${name}: wrong input contents or ID for ${message.text}`);
    }
  }
  return defects;
}

function exactInput(item: Received, message: Sent, inboxes: ReadonlyMap<string, Inbox>) {
  const from = inboxes.get(message.from)?.conversation;
  const envelope = `<sender kind="conversation" conversation="${from}" name="${inboxes.get(message.from)?.name ?? message.from}"/>\n`;
  const body = message.body ?? message.text;
  return (
    item.text === envelope + body &&
    (item.user === true ? message.to !== "main" && item.first === true : item.id === message.id)
  );
}

const cancelled = { error: TEXT.endedWithoutAnswer("aborted") };
function awaited(message: Sent, ending: Disposition | undefined) {
  if (message.cancelled === true || ending === "withdrawn") {
    return cancelled;
  }
  if (ending === undefined || ending === "held") {
    return undefined;
  }
  const { outcome } = ending;
  if (outcome.state !== "answered") {
    return { error: outcome.text };
  }
  if (message.reply !== true) {
    return { text: outcome.text };
  }
  return outcome.reply === undefined ? { error: TEXT.missingReply } : { result: outcome.reply };
}

function obligationDefects(message: Sent, ending: Disposition | undefined) {
  if (message.ok === false || message.to === "main") {
    return [];
  }
  if (ending === undefined) {
    return [`${message.text}: no terminal disposition`];
  }
  return message.wait && !isDeepStrictEqual(message.got, awaited(message, ending))
    ? [`${message.text}: wrong waited answer`]
    : [];
}

const groupKey = (message: Sent, ending: Ending) =>
  JSON.stringify([message.from, message.to, ending.part]);

export function reportObligations(
  sent: ReadonlyArray<Sent>,
  endings: ReadonlyMap<string, Disposition>,
) {
  const endingMessages = sent.flatMap((message) => {
    const ending = endings.get(message.text);
    return message.ok !== false && typeof ending === "object" ? [{ message, ending }] : [];
  });
  const reportedAnswers = new Set<string>();
  const reportedStops = new Set<string>();
  return endingMessages.flatMap(({ message, ending }) => {
    if (message.wait || ending.quiet === true || message.to === "main") {
      return [];
    }
    const key = groupKey(message, ending);
    const { outcome } = ending;
    if (outcome.state === "answered") {
      if (reportedAnswers.has(key)) {
        return [];
      }
      reportedAnswers.add(key);
    }
    if (outcome.state === "stopped" && outcome.cause !== "provider") {
      if (reportedStops.has(key)) {
        return [];
      }
      reportedStops.add(key);
    }
    return [{ message, ending, report: outcome }];
  });
}

export const expectedReportText = (conversation: string, name: string, outcome: RunOutcome) =>
  `<sender kind="subagent" conversation="${conversation}" name="${name}" outcome="${outcome.state}"/>\n${outcome.text}`;

export type ReportChecks = {
  order?: ReadonlyArray<{ name: string; before: string; after: string }>;
  held?: ReadonlyMap<string, ReadonlyArray<string>>;
  owed?: ReadonlyMap<string, OwedMessage>;
};

function isHeldReport(
  checks: ReportChecks,
  message: Sent,
  inboxes: ReadonlyMap<string, Inbox>,
  text: string,
) {
  const { from, to, id } = message;
  if (id === undefined || checks.held?.get(from)?.includes(`report:${message.text}`) !== true) {
    return false;
  }
  const endpoint = (name: string) => ({
    kind: "subagent",
    name: inboxes.get(name)?.name ?? name,
    conversation: inboxes.get(name)?.conversation,
  });
  return isDeepStrictEqual(checks.owed?.get(`report:${id}`), {
    id: `report:${id}`,
    from: endpoint(to),
    to: endpoint(from),
    text,
    answer: "none",
    held: true,
  });
}

function findReport(
  entries: ReadonlyArray<Received>,
  text: string,
  id: string | undefined,
  child: boolean,
) {
  const exact = entries.findIndex(
    (item) => id !== undefined && item.text === text && item.id === `report:${id}`,
  );
  return exact === -1 && child
    ? entries.findIndex((item) => item.text === text && item.first === true)
    : exact;
}

type ExpectedReport = ReturnType<typeof reportObligations>[number];

function siblingOrder(name: string, expected: ReadonlyArray<ExpectedReport>) {
  if (name === "main") {
    return [];
  }
  const parts = Map.groupBy(expected, ({ message, ending }) => groupKey(message, ending));
  return [...parts.values()].flatMap((items) =>
    items.slice(1).map(({ message }, index) => ({
      name,
      before: `report:${items[index]?.message.text}`,
      after: `report:${message.text}`,
    })),
  );
}

function matchReports(
  name: string,
  inbox: ReadonlyArray<Received>,
  expected: ReadonlyArray<ExpectedReport>,
  inboxes: ReadonlyMap<string, Inbox>,
  checks: ReportChecks,
) {
  const remaining = inbox.filter((item) => report(item));
  const positions = new Map<string, number>();
  const defects = expected.flatMap(({ message, ending, report: outcome }) => {
    const { to, id } = message;
    const text = expectedReportText(
      inboxes.get(to)?.conversation ?? "",
      inboxes.get(to)?.name ?? to,
      outcome,
    );
    const index = findReport(remaining, text, id, name !== "main");
    const item = remaining[index];
    const held = isHeldReport(checks, message, inboxes, text);
    if (item === undefined) {
      return held
        ? []
        : [`${message.text}: missing exact ${ending.outcome.state} report from ${to} to ${name}`];
    }
    positions.set(`report:${message.text}`, inbox.indexOf(item));
    remaining.splice(index, 1);
    return held ? [`${message.text}: report both held and delivered`] : [];
  });
  if (remaining.length > 0) {
    defects.push(`${name}: ${remaining.length} unexpected reports`);
  }
  return { positions, defects };
}

function reportDefects(
  sent: ReadonlyArray<Sent>,
  endings: ReadonlyMap<string, Disposition>,
  inboxes: ReadonlyMap<string, Inbox>,
  checks: ReportChecks,
) {
  const byRecipient = Map.groupBy(reportObligations(sent, endings), ({ message }) => message.from);
  const order = Map.groupBy(checks.order ?? [], ({ name }) => name);
  return [...new Set([...inboxes.keys(), ...byRecipient.keys()])].flatMap((name) => {
    const inbox = inboxes.get(name)?.entries ?? [];
    const expected = byRecipient.get(name) ?? [];
    const { positions, defects } = matchReports(name, inbox, expected, inboxes, checks);
    const constraints = [...(order.get(name) ?? []), ...siblingOrder(name, expected)];
    const position = (key: string) =>
      positions.get(key) ?? inbox.findIndex(({ text }) => inputMarker(text) === key);
    return [
      ...defects,
      ...constraints.flatMap(({ before, after }) => {
        const left = position(before);
        const right = position(after);
        return left >= 0 && right >= 0 && left >= right
          ? [`${name}: ${before} must precede ${after}`]
          : [];
      }),
    ];
  });
}

function savedEndpoint(name: string, inboxes: ReadonlyMap<string, Inbox>): Endpoint | undefined {
  const conversation = inboxes.get(name)?.conversation;
  if (conversation === undefined) {
    return undefined;
  }
  return name === "main"
    ? { kind: "main", conversation }
    : { kind: "subagent", name: inboxes.get(name)?.name ?? name, conversation };
}

export function savedQuestionDefects(
  sent: ReadonlyArray<Sent>,
  endings: ReadonlyMap<string, Disposition>,
  owed: ReadonlyMap<string, OwedMessage>,
  inboxes: ReadonlyMap<string, Inbox>,
) {
  return sent.flatMap((message) => {
    const { id, text, from, to, wait, task } = message;
    const actual = owed.get(id ?? "");
    if (endings.get(text) !== "held") {
      return actual === undefined ? [] : [`${text}: settled question is still owed`];
    }
    const sender = savedEndpoint(from, inboxes);
    const held = {
      id,
      from: sender,
      to: savedEndpoint(to, inboxes),
      text: `<sender kind="conversation" conversation="${sender?.conversation}" name="${inboxes.get(from)?.name ?? from}"/>\n${message.body ?? text}`,
      answer: wait ? "wait" : "report",
      ...(task === undefined ? null : { task }),
      held: true,
    };
    return isDeepStrictEqual(actual, held) ? [] : [`${text}: held question was not saved intact`];
  });
}

export function publicationDefects(
  writes: ReadonlyArray<{ to: string; entry: RunInput; saved: OwedMessage | undefined }>,
) {
  return writes.flatMap(({ to, entry: written, saved }) =>
    saved?.to.conversation === to &&
    saved.answer === "none" &&
    saved.id === written.id &&
    saved.text === written.text
      ? []
      : [`${written.id}: sibling report was published before its decision was saved`],
  );
}

function duplicateIds(name: string, entries: ReadonlyArray<Received>) {
  const ids = entries.flatMap(({ id }) => (id === undefined ? [] : [id]));
  return new Set(ids).size === ids.length ? [] : [`${name}: duplicate delivery IDs`];
}

export function deliveryDefects(
  sent: ReadonlyArray<Sent>,
  endings: ReadonlyMap<string, Disposition>,
  inboxes: ReadonlyMap<string, Inbox>,
  checks: ReportChecks = {},
) {
  const recipients = Map.groupBy(sent, ({ to }) => to);
  const names = new Set([...inboxes.keys(), ...recipients.keys()]);
  return [
    ...[...names].flatMap((name) => {
      const entries = inboxes.get(name)?.entries ?? [];
      return [
        ...duplicateIds(name, entries),
        ...inputDefects(name, recipients.get(name) ?? [], entries, endings, inboxes),
      ];
    }),
    ...sent.flatMap((message) => obligationDefects(message, endings.get(message.text))),
    ...sent.flatMap(({ id, ok, text }) =>
      id === undefined && ok !== false ? [`${text}: accepted input has no durable ID`] : [],
    ),
    ...reportDefects(sent, endings, inboxes, checks),
  ];
}

export function endingWindowQuestion(
  facts: SettlementFacts,
  question: { beforeExit: boolean; first: boolean; taken: boolean; withdrawnBeforeExit: boolean },
  ending: {
    outcome: RunOutcome;
    establishedFailure: boolean;
    reportFirst: boolean;
    oldestEligible: boolean;
  },
) {
  const failedFirst =
    ending.establishedFailure &&
    question.beforeExit &&
    (question.first ||
      (ending.reportFirst && ending.oldestEligible && !question.withdrawnBeforeExit));
  return settleQuestion({
    ...facts,
    ...(question.taken || failedFirst
      ? {
          established: {
            part: facts.part,
            outcome: ending.outcome,
            ...(!question.taken && { unread: true as const }),
          },
        }
      : null),
  });
}
