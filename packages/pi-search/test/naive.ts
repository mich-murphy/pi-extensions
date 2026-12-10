import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type Block = { readonly type: string; readonly text?: string; readonly arguments?: unknown };

export type Header = { readonly id: string; readonly before: boolean };

const HEADER = /^\[(?<id>[^\]\n]+)\] (?<rest>.*)$/gmu;
const NAIVE_WORD = /[\p{L}\p{N}_]+/gu;

export function naiveFold(text: string): string {
  return text.replaceAll(/[^İ]+/gu, (run) => run.toLowerCase());
}

function blockTexts(block: Block): Array<string> {
  if (block.type === "toolCall") {
    return [JSON.stringify(block.arguments)];
  }

  return block.type === "text" ? [block.text ?? ""] : [];
}

export function naiveParts(entry: SessionEntry): Array<string> {
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return [entry.summary];
  }

  if (entry.type !== "message" || !("content" in entry.message)) {
    return [];
  }

  const { message } = entry;

  if (typeof message.content === "string") {
    return [message.content];
  }

  const texts = message.content.flatMap((block: Block) => blockTexts(block));

  return message.role === "toolResult" ? [texts.join("\n")] : texts;
}

export function naiveNeedles(query: string): Array<string> {
  const folded = naiveFold(query);
  const phrases = [...folded.matchAll(/"(?<phrase>[^"]+)"/gu)].map(
    (match) => match.groups?.phrase ?? "",
  );
  const chunks = folded
    .replaceAll(/"[^"]+"/gu, " ")
    .split(/\s+/u)
    .filter((chunk) => /[^\p{L}\p{N}_]/u.test(chunk) && chunk.length >= 4);
  const whole = folded.replaceAll('"', "").trim();
  const words = (folded.replaceAll('"', " ").match(NAIVE_WORD) ?? []).filter(
    (word) => word.length >= 2,
  );

  return [...new Set([...words, ...phrases, ...chunks, ...(whole.includes(" ") ? [whole] : [])])];
}

export function regexOf(query: string): RegExp | undefined {
  const parsed = /^\/(?<source>.+)\/(?<flags>[a-z]*)$/su.exec(query.trim())?.groups;

  return parsed?.source === undefined
    ? undefined
    : new RegExp(parsed.source, (parsed.flags ?? "").replaceAll(/[gy]/gu, ""));
}

export function naiveCount(branch: ReadonlyArray<SessionEntry>, query: string): number {
  const parts = branch.flatMap((entry) => naiveParts(entry));
  const regex = regexOf(query);

  if (regex !== undefined) {
    return parts.filter((part) => regex.test(part)).length;
  }

  const needles = naiveNeedles(query);

  return parts.filter((part) => needles.some((needle) => naiveFold(part).includes(needle))).length;
}

export function matchCount(output: string): number {
  const counted = /^(?<count>\d+) matching parts/u.exec(output)?.groups?.count;

  return counted === undefined ? 0 : Number(counted);
}

export function headers(output: string): Array<Header> {
  return [...output.matchAll(HEADER)].map((match) => ({
    id: match.groups?.id ?? "",
    before: (match.groups?.rest ?? "").includes("· before compaction"),
  }));
}

export function keptPosition(branch: ReadonlyArray<SessionEntry>): number {
  const last = branch.findLastIndex((entry) => entry.type === "compaction");
  const compaction = branch[last];

  if (compaction?.type !== "compaction") {
    return 0;
  }

  const kept = branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId);

  return kept >= 0 ? kept : last;
}

export function clampNeighbours(value: number | undefined, fallback: number): number {
  const wanted = value ?? fallback;

  return Number.isFinite(wanted) ? Math.floor(Math.min(10, Math.max(0, wanted))) : fallback;
}

export function clampLimit(limit: number | undefined): number {
  return Math.min(20, Math.max(1, Math.floor(limit ?? 6)));
}
