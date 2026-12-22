import { compactLedger } from "./compact.ts";
import { appendEvent, LAYERS, readLedger } from "./ledger.ts";
import type { LedgerRead } from "./ledger.ts";
import { OUTCOMES_USAGE, outcomesCommand } from "./outcomes-command.ts";
import { UNATTRIBUTED } from "./owner.ts";
import { byTime, deriveGroups, groupRecords, isClosed, listReports } from "./queue.ts";
import type { Group, GroupRecords } from "./queue.ts";
import { TRIAGE_USAGE, triageCommand } from "./triage-cli.ts";
import { suppressionCheck } from "./triage-select.ts";

export type CliIo = {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly ledger: string;
};

type Layer = (typeof LAYERS)[number];

const USAGE = `Usage:
  pi-feedback queue [--all] [--json] [ledger.jsonl ...]
  pi-feedback reports [--json] [ledger.jsonl ...]
  pi-feedback resolve <group> <commit> <${LAYERS.join("|")}>
  pi-feedback dismiss <group> <reason>
  pi-feedback reopen <group> <reason>
  pi-feedback compact
${OUTCOMES_USAGE}
${TRIAGE_USAGE}`;

const HEADER = [
  "READY",
  "RANK",
  "SESSIONS",
  "PARENT/SELF",
  "RECORDS",
  "STATUS",
  "OWNER",
  "FIXED IN",
  "GROUP",
  "AREA",
  "EXAMPLE",
];
type View = "queue" | "reports";

function isLayer(value: string | undefined): value is Layer {
  return LAYERS.some((layer) => layer === value);
}

async function readAll(files: ReadonlyArray<string>): Promise<LedgerRead> {
  const reads = await Promise.all(files.map(async (file) => readLedger(file)));

  return {
    events: reads.flatMap((read) => read.events),
    skipped: reads.reduce((total, read) => total + read.skipped, 0),
  };
}

function lineageCount(group: Group): string {
  if (group.parentOrSelfSessions === null) {
    return "?";
  }

  const prefix = group.parentOrSelfRecords < group.records ? ">=" : "";

  return `${prefix}${group.parentOrSelfSessions}`;
}

type QueueRow = Group & { readonly area: string | undefined };

function queueRow({ group, live, linked }: GroupRecords): QueueRow {
  const reported = [...linked, ...live]
    .toSorted((a, b) => byTime(a, b))
    .flatMap((event) => (event.type === "report" ? (event.area ?? []) : []));
  const server = /^mcp__(?<server>.+?)__.+$/u.exec(group.tool ?? "")?.groups?.server;
  const area = reported.at(-1) ?? (server === undefined ? undefined : `mcp:${server}`);

  return { ...group, area };
}

function forReview({ group, live }: GroupRecords): boolean {
  if (isClosed(group.status)) {
    return false;
  }

  if (
    group.status === "reopened" ||
    group.linkedReports.length > 0 ||
    group.userReports.length > 0
  ) {
    return true;
  }

  return (
    group.records > 0 &&
    (group.owner !== UNATTRIBUTED || group.piCore || live.some((event) => event.type === "report"))
  );
}

function row(group: QueueRow): Array<string> {
  return [
    group.ready ? "yes" : "no",
    String(group.rank),
    String(group.sessions),
    lineageCount(group),
    String(group.records),
    group.status,
    group.piCore ? "pi-core" : group.owner,
    group.fixedIn ?? "-",
    group.id,
    group.area?.replaceAll(/[\p{Cc}\s]+/gu, " ") ?? "-",
    group.example,
  ];
}

function formatTable(
  header: ReadonlyArray<string>,
  body: ReadonlyArray<ReadonlyArray<string>>,
): string {
  const rows = [header, ...body];
  const widths = header.map((label, column) => {
    let width = label.length;

    for (const cells of body) {
      width = Math.max(width, cells[column]?.length ?? 0);
    }

    return width;
  });

  const last = header.length - 1;

  const lines = rows.map((cells) =>
    cells
      .map((cell, column) => (column === last ? cell : cell.padEnd(widths[column] ?? 0)))
      .join("  "),
  );

  return `${lines.join("\n")}\n`;
}

function formatGroups(groups: ReadonlyArray<QueueRow>, open: number): string {
  if (groups.length > 0) {
    return formatTable(
      HEADER,
      groups.map((group) => row(group)),
    );
  }

  return open === 0
    ? "No open groups.\n"
    : `Nothing to review. Open groups hidden: ${open}. Rerun with --all to list them.\n`;
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function formatReports(reports: ReturnType<typeof listReports>): string {
  if (reports.length === 0) {
    return "No reports.\n";
  }

  const rows = reports.map((report) => {
    const text = report.type === "user" ? report.reason : report.summary;
    const impact = report.type === "user" ? "-" : report.impact;
    const source = report.type === "user" ? "user" : "model";
    const line = text.replaceAll(/[\p{Cc}\s]+/gu, " ").trim();

    return [report.at, report.group, source, report.owner, impact, line];
  });

  return formatTable(["AT", "GROUP", "SOURCE", "OWNER", "IMPACT", "SUMMARY"], rows);
}

async function readView(view: View, args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const options = new Set(args.filter((arg) => arg.startsWith("--")));
  const unknown = [...options].find(
    (option) => option !== "--json" && !(view === "queue" && option === "--all"),
  );

  if (unknown !== undefined) {
    io.err(`Unknown option ${unknown}.\n${USAGE}`);

    return 2;
  }

  const files = args.filter((arg) => !arg.startsWith("--"));
  const { events, skipped } = await readAll(files.length > 0 ? files : [io.ledger]);

  if (skipped > 0) {
    io.err(`Skipped ${skipped} unreadable ledger lines.\n`);
  }

  if (view === "reports") {
    const reports = listReports(events);
    io.out(options.has("--json") ? json(reports) : formatReports(reports));

    return 0;
  }

  const isSuppressed = suppressionCheck(events);
  const entries = groupRecords(events);
  const groups = entries.flatMap((entry) => {
    const suppressed = isSuppressed(entry);
    if (!options.has("--all") && (!forReview(entry) || suppressed)) {
      return [];
    }

    const item = queueRow(entry);

    return [suppressed ? { ...item, ready: false } : item];
  });

  const open = entries.filter(({ group }) => !isClosed(group.status)).length;
  io.out(options.has("--json") ? json(groups) : formatGroups(groups, open));

  return 0;
}

async function knownGroup(io: CliIo, group: string): Promise<boolean> {
  const { events } = await readLedger(io.ledger);

  if (deriveGroups(events).some((known) => known.id === group)) {
    return true;
  }

  io.err(`No group ${group} in ${io.ledger}.\n`);

  return false;
}

async function resolve(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const [group, commit, layer, ...extra] = args;

  if (group === undefined || commit === undefined || !isLayer(layer) || extra.length > 0) {
    io.err(USAGE);

    return 2;
  }

  if (!(await knownGroup(io, group))) {
    return 1;
  }

  await appendEvent(io.ledger, { type: "resolve", group, commit, layer });
  io.out(`Resolved ${group} with ${commit} (${layer}).\n`);

  return 0;
}

async function changeStatus(
  type: "dismiss" | "reopen",
  args: ReadonlyArray<string>,
  io: CliIo,
): Promise<number> {
  const [group, ...words] = args;
  const reason = words.join(" ").trim();

  if (group === undefined || reason === "") {
    io.err(USAGE);

    return 2;
  }

  if (!(await knownGroup(io, group))) {
    return 1;
  }

  await appendEvent(io.ledger, { type, group, reason });
  io.out(`${type === "dismiss" ? "Dismissed" : "Reopened"} ${group}.\n`);

  return 0;
}

async function compact(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  if (args.length > 0) {
    io.err(USAGE);

    return 2;
  }

  const { kept, removed, shortened } = await compactLedger(io.ledger, new Date(), true);
  io.out(`Kept ${kept} rows, removed ${removed}, shortened ${shortened}.\n`);

  return 0;
}

const COMMANDS = new Map(
  Object.entries({
    queue: readView.bind(undefined, "queue"),
    reports: readView.bind(undefined, "reports"),
    resolve,
    dismiss: changeStatus.bind(undefined, "dismiss"),
    reopen: changeStatus.bind(undefined, "reopen"),
    compact,
    outcomes: outcomesCommand,
    triage: triageCommand,
  }),
);

export async function runCli(args: ReadonlyArray<string>, io: CliIo): Promise<number> {
  const [command = "help", ...rest] = args;
  const run = COMMANDS.get(command);

  if (run === undefined) {
    const asked = command === "help" || command === "--help";
    (asked ? io.out : io.err)(USAGE);

    return asked ? 0 : 2;
  }

  try {
    return await run(rest, io);
  } catch (error) {
    if (error instanceof TypeError) {
      io.err(`${error.message}\n`);

      return 2;
    }

    throw error;
  }
}
