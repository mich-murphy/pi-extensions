import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { groupId } from "./fingerprint.ts";
import { cleanLedgerText, keepEnds } from "./ledger.ts";
import type { LedgerEvent, RecordEvent } from "./ledger.ts";
import { deriveGroups } from "./queue.ts";
import type { Group } from "./queue.ts";
import { redact } from "./redact.ts";
import { run, TRIAGE_TIMEOUT } from "./triage-exec.ts";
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

function isRecord(event: LedgerEvent): event is RecordEvent {
  return event.type === "signal" || event.type === "report" || event.type === "user";
}

function liveRecords(events: ReadonlyArray<LedgerEvent>, group: Group): Array<RecordEvent> {
  const since = group.resolution?.at ?? "";

  return events.filter(
    (event): event is RecordEvent =>
      isRecord(event) &&
      groupId(event.owner, event.fingerprint) === group.id &&
      event.at > since &&
      !isExcluded(event),
  );
}

function examplesOf(events: ReadonlyArray<LedgerEvent>, group: Group): Array<RecordEvent> {
  const seen = new Set<string>();
  const newest = liveRecords(events, group).toSorted(
    (a, b) => Number(b.at > a.at) - Number(b.at < a.at),
  );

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
  session: string,
  toolCallId: string,
): EvidenceBundle["callExcerpts"][number] | undefined {
  let call: typeof ToolCallBlock.Type | undefined;
  let result: string | undefined;

  for (const line of text.split("\n")) {
    const entry = Option.getOrUndefined(decodeLine(line));
    const message = entry?.message;

    if (message?.role === "assistant") {
      call ??= message.content.find(
        (block): block is typeof ToolCallBlock.Type => isToolCall(block) && block.id === toolCallId,
      );
    } else if (message?.toolCallId === toolCallId) {
      result = message.content.flatMap((block) => (isText(block) ? [block.text] : [])).join("\n");
    }
  }

  return call === undefined
    ? undefined
    : {
        session,
        toolCallId,
        tool: call.name,
        arguments: cleanLedgerText(redactedJson(call.arguments)),
        result: cleanLedgerText(result ?? ""),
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
      const file = files.find((path) => path.endsWith(`_${event.session}.jsonl`));

      if (event.type !== "signal" || event.toolCallId === undefined || file === undefined) {
        return [];
      }

      const text = await readFile(file, "utf8");

      return excerptFrom(text, event.session, event.toolCallId) ?? [];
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

function relatedGroupsOf(
  events: ReadonlyArray<LedgerEvent>,
  group: Group,
): EvidenceBundle["relatedGroups"] {
  const target = fingerprintBody(group.fingerprint);

  return deriveGroups(events)
    .flatMap((candidate) => {
      if (
        candidate.id === group.id ||
        candidate.owner !== group.owner ||
        candidate.status === "resolved" ||
        candidate.records === 0
      ) {
        return [];
      }

      const score = overlap(target, fingerprintBody(candidate.fingerprint));

      return score >= MIN_OVERLAP_SCORE ? [{ candidate, score }] : [];
    })
    .toSorted((a, b) => b.score - a.score)
    .slice(0, RELATED_GROUPS)
    .map(({ candidate }) => ({
      id: candidate.id,
      fingerprint: keepEnds(
        redact(candidate.fingerprint).toWellFormed(),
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
  const examples = examplesOf(events, group);
  const linked = new Set([...group.linkedReports, ...group.userReports]);
  const gitLog =
    options.gitLog ??
    (async (args) =>
      run("git", args, {
        cwd: options.repo,
        timeout: TRIAGE_TIMEOUT,
      }));
  const owned = await ownerPackage(options.repo, group.owner, gitLog);
  const bundle: EvidenceBundle = {
    group: {
      id: group.id,
      owner: group.owner,
      fingerprint: group.fingerprint,
      status: group.status,
      records: group.records,
      sessions: group.sessions,
      rate: group.rate,
      rateBeforeResolve: group.rateBeforeResolve,
    },
    examples,
    reports: events.filter((event) => linked.has(event.id)),
    callExcerpts: await callExcerpts(options.agentDir, examples),
    priorResolutions: events.filter(
      (event) => (event.type === "resolve" || event.type === "triage") && event.group === group.id,
    ),
    relatedGroups: relatedGroupsOf(events, group),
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
  const evidence = JSON.stringify(bundle, null, 2).replaceAll("<", String.raw`\u003c`);

  const data = `<data source="pi-feedback" group="${bundle.group.id}" trust="untrusted">\n${evidence}\n</data>`;

  return template.replaceAll("{{group}}", bundle.group.id).replace("{{evidence}}", () => data);
}
