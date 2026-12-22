import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Option, Schema } from "effect";
import { reportFingerprint, signalFingerprint, userFingerprint } from "./fingerprint.ts";
import { cleanLedgerText, keepEnds } from "./ledger.ts";
import type { LedgerEvent, RecordEvent, Signal } from "./ledger.ts";
import { groupRecords, isClosed } from "./queue.ts";
import type { Group, GroupRecords } from "./queue.ts";
import { redact } from "./redact.ts";
import { run, TRIAGE_TIMEOUT } from "./triage-exec.ts";
import { isRecord } from "./triage-select.ts";
import { isExcluded } from "./verdict.ts";

const byName = (a: string, b: string): number => Number(a > b) - Number(a < b);

const EXAMPLES = 5;
const RECENT_COMMITS = 10;
const RELATED_GROUPS = 5;
const RELATED_FINGERPRINT_LIMIT = 120;
const MIN_OVERLAP_TERMS = 2;
const MIN_OVERLAP_SCORE = 0.4;

export type EvidenceBundle = {
  readonly group: Pick<
    Group,
    | "id"
    | "owner"
    | "fingerprint"
    | "status"
    | "records"
    | "sessions"
    | "rate"
    | "rateBeforeResolve"
  >;
  readonly examples: ReadonlyArray<RecordEvent>;
  readonly reports: ReadonlyArray<LedgerEvent>;
  readonly callExcerpts: ReadonlyArray<{
    readonly session: string;
    readonly toolCallId: string;
    readonly tool: string;
    readonly arguments: string;
    readonly result: string;
  }>;
  readonly ownerPackage?: { readonly dir: string; readonly recentCommits: ReadonlyArray<string> };
  readonly upstreamPackage?: { readonly name: string; readonly installDir: string | null };
  readonly priorResolutions: ReadonlyArray<LedgerEvent>;
  readonly relatedGroups: ReadonlyArray<{ readonly id: string; readonly fingerprint: string }>;
  readonly ledgerDigest: string;
};

export function digest(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function examplesOf(live: ReadonlyArray<RecordEvent>): Array<RecordEvent> {
  const seen = new Set<string>();
  const newest = live.filter((event) => !isExcluded(event)).toReversed();

  return newest
    .filter((event) => !seen.has(event.session) && Boolean(seen.add(event.session)))
    .slice(0, EXAMPLES);
}

const SessionLine = Schema.Struct({
  type: Schema.Literal("message"),
  message: Schema.Union([
    Schema.Struct({
      role: Schema.Literal("assistant"),
      content: Schema.Array(Schema.Unknown),
    }),
    Schema.Struct({
      role: Schema.Literal("toolResult"),
      toolCallId: Schema.String,
      content: Schema.Array(Schema.Unknown),
    }),
  ]),
});

const ToolCallBlock = Schema.Struct({
  type: Schema.Literal("toolCall"),
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.Unknown,
});

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(SessionLine));
const isToolCall = Schema.is(ToolCallBlock);
const isText = Schema.is(TextBlock);

function redactedJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string") {
      return redact(item);
    }

    return typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).map(([key, inner]) => [redact(key), inner]))
      : item;
  });
}

function excerptFrom(
  text: string,
  { session, tool }: Signal,
  toolCallId: string,
): EvidenceBundle["callExcerpts"][number] | undefined {
  const calls: Array<typeof ToolCallBlock.Type> = [];
  const results: Array<string> = [];

  for (const line of text.split("\n")) {
    const entry = Option.getOrUndefined(decodeLine(line));
    const message = entry?.message;

    if (message?.role === "assistant") {
      calls.push(
        ...message.content.filter(
          (block): block is typeof ToolCallBlock.Type =>
            isToolCall(block) && block.id === toolCallId,
        ),
      );
    } else if (message?.toolCallId === toolCallId) {
      results.push(
        message.content.flatMap((block) => (isText(block) ? [block.text] : [])).join("\n"),
      );
    }
  }

  const [call] = calls;
  const reused = calls.length > 1 || results.length > 1;

  return call?.name !== tool || reused
    ? undefined
    : {
        session,
        toolCallId,
        tool,
        arguments: cleanLedgerText(redactedJson(call.arguments)),
        result: cleanLedgerText(results[0] ?? ""),
      };
}

async function sessionFiles(agentDir: string): Promise<ReadonlyArray<string>> {
  const root = join(agentDir, "sessions");
  const dirs = await readdir(root).catch(() => []);
  const listed = await Promise.all(
    dirs.toSorted(byName).map(async (dir) =>
      readdir(join(root, dir)).then(
        (names) => names.toSorted(byName).map((name) => join(root, dir, name)),
        () => [],
      ),
    ),
  );

  return listed.flat();
}

async function callExcerpts(
  agentDir: string,
  examples: ReadonlyArray<RecordEvent>,
): Promise<EvidenceBundle["callExcerpts"]> {
  const files = await sessionFiles(agentDir);
  const found = await Promise.all(
    examples.map(async (event) => {
      const file = files.find(
        (path) => basename(path).split("_").slice(1).join("_") === `${event.session}.jsonl`,
      );

      if (event.type !== "signal" || event.toolCallId === undefined || file === undefined) {
        return [];
      }

      const text = await readFile(file, "utf8");

      return excerptFrom(text, event, event.toolCallId) ?? [];
    }),
  );

  return found.flat();
}

type GitLog = (args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }>;

async function ownerPackage(
  repo: string,
  owner: string,
  gitLog: GitLog,
): Promise<EvidenceBundle["ownerPackage"]> {
  const dir = join("packages", owner);
  const present = await stat(join(repo, dir)).then(
    (info) => info.isDirectory(),
    () => false,
  );

  if (!present) {
    return undefined;
  }

  const log = await gitLog(["log", `-${RECENT_COMMITS}`, "--format=%h %s", "--", dir]);

  return { dir, recentCommits: log.stdout.split("\n").filter((line) => line !== "") };
}

function fingerprintBody(text: string): string {
  return redact(text)
    .replace(/^\S+:\s+/u, "")
    .replaceAll(/<\/?\w+>/gu, " ")
    .normalize("NFKC")
    .toLowerCase();
}

function terms(text: string): Set<string> {
  return new Set(
    (text.match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter(
      (term) => term !== "error" && term !== "failed",
    ),
  );
}

function overlap(left: string, right: string): number {
  const header = /^.*?:\s+/u.exec(left)?.[0];
  const start = header !== undefined && right.startsWith(header) ? header.length : 0;
  const a = terms(left.slice(start));
  const b = terms(right.slice(start));
  const shared = [...a].filter((term) => b.has(term)).length;

  return shared < MIN_OVERLAP_TERMS ? 0 : (2 * shared) / (a.size + b.size);
}

function rebuiltFingerprint(event: RecordEvent): string {
  if (event.type === "signal") {
    return signalFingerprint(event.tool, redact(event.error));
  }

  return event.type === "report"
    ? reportFingerprint(redact(event.area ?? event.owner), redact(event.component), event.kind)
    : userFingerprint(redact(event.reason));
}

function sentFingerprint(saved: string, records: ReadonlyArray<RecordEvent>): string {
  const sent = redact(saved);

  return records.some((event) => redact(rebuiltFingerprint(event)) === sent) ? sent : "<withheld>";
}

function sentRecord<Event extends RecordEvent>(event: Event): Event {
  return { ...event, fingerprint: sentFingerprint(event.fingerprint, [event]) };
}

function relatedGroupsOf(
  groups: ReadonlyArray<GroupRecords>,
  group: Group,
): EvidenceBundle["relatedGroups"] {
  const target = fingerprintBody(group.fingerprint);

  return groups
    .flatMap(({ group: candidate, all }) => {
      if (
        candidate.id === group.id ||
        candidate.owner !== group.owner ||
        isClosed(candidate.status) ||
        candidate.records === 0
      ) {
        return [];
      }

      const score = overlap(target, fingerprintBody(candidate.fingerprint));

      return score >= MIN_OVERLAP_SCORE ? [{ candidate, all, score }] : [];
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, RELATED_GROUPS)
    .map(({ candidate, all }) => ({
      id: candidate.id,
      fingerprint: keepEnds(
        sentFingerprint(candidate.fingerprint, all).toWellFormed(),
        RELATED_FINGERPRINT_LIMIT,
        0,
      ),
    }));
}

export async function gatherEvidence(options: {
  readonly events: ReadonlyArray<LedgerEvent>;
  readonly ledgerDigest: string;
  readonly group: Group;
  readonly agentDir: string;
  readonly repo: string;
  readonly gitLog?: (args: ReadonlyArray<string>) => Promise<{ readonly stdout: string }>;
}): Promise<EvidenceBundle> {
  const { events, group } = options;
  const queue = groupRecords(events);
  const records = queue.find((known) => known.group.id === group.id);
  const examples = examplesOf(records?.live ?? []);
  const linked = new Set([...group.linkedReports, ...group.userReports]);
  const gitLog =
    options.gitLog ??
    (async (args) =>
      run("git", args, {
        cwd: options.repo,
        timeout: TRIAGE_TIMEOUT,
      }));
  const owned = await ownerPackage(options.repo, group.owner, gitLog);
  const fingerprint = sentFingerprint(group.fingerprint, records?.all ?? []);
  const bundle: EvidenceBundle = {
    group: {
      id: group.id,
      owner: group.owner,
      fingerprint,
      status: group.status,
      records: group.records,
      sessions: group.sessions,
      rate: group.rate,
      rateBeforeResolve: group.rateBeforeResolve,
    },
    examples: examples.map((event) => ({ ...event, fingerprint })),
    reports: events.flatMap((event) =>
      isRecord(event) && linked.has(event.id) ? [sentRecord(event)] : [],
    ),
    callExcerpts: await callExcerpts(options.agentDir, examples),
    priorResolutions: events.filter(
      (event) =>
        (event.type === "resolve" || event.type === "dismiss" || event.type === "triage") &&
        event.group === group.id,
    ),
    relatedGroups: relatedGroupsOf(queue, group),
    ledgerDigest: options.ledgerDigest,
  };

  if (group.fixedIn === "upstream") {
    return { ...bundle, upstreamPackage: { name: group.owner, installDir: group.ownerDir } };
  }

  return owned === undefined ? bundle : { ...bundle, ownerPackage: owned };
}

export function promptVersion(template: string): string {
  return digest(template).slice(0, 16);
}

export function renderPrompt(template: string, bundle: EvidenceBundle): string {
  const evidence = JSON.stringify(
    bundle,
    (_key, value: unknown) => (typeof value === "string" ? redact(value) : value),
    2,
  ).replaceAll("<", String.raw`\u003c`);

  const data = `<data source="pi-feedback" group="${bundle.group.id}" trust="untrusted">\n${evidence}\n</data>`;

  return template.replaceAll("{{group}}", bundle.group.id).replace("{{evidence}}", () => data);
}
