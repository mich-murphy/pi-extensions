import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox";

const SEPARATOR = "\u0000";
const BLOCK_CHARS = 1_048_576;
const WORD = /[\p{L}\p{N}_]+/gu;
const NON_WORD = /[^\p{L}\p{N}_]/u;
const WHITESPACE = /\s+/gu;
const REGEX_QUERY = /^\/(?<source>.+)\/(?<flags>[a-z]*)$/su;
const QUOTED = /"(?<phrase>[^"]+)"/gu;
const K1 = 1.2;
const B = 0.75;
const TERM_CAP = 50;
const REGEX_MATCH_CAP = 20;
const MARK_CAP = 12;
const EXCERPT_BUDGETS: ReadonlyArray<number> = [1600, 700, 500];
const LATER_EXCERPT = 260;
const MIN_EXCERPT = 120;
const OUTPUT_BUDGET = 5000;
const LINK_CHARS = 240;
const DEFAULT_LIMIT = 6;
const MAX_LIMIT = 20;
const MIN_CHUNK_PHRASE = 4;
const READ_PART_CHARS = 3000;
const READ_TOTAL_CHARS = 9000;
const MAX_NEIGHBOURS = 10;
const DEFAULT_AFTER = 2;

const HISTORY_SOURCE = Type.Union([
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("tool_call"),
  Type.Literal("tool_result"),
  Type.Literal("user_bash"),
  Type.Literal("custom"),
  Type.Literal("summary"),
]);

const PART_META = Type.Object({
  id: Type.String(),
  source: HISTORY_SOURCE,
  tool: Type.Optional(Type.String()),
  isError: Type.Optional(Type.Boolean()),
  timestamp: Type.String(),
  beforeCompaction: Type.Boolean(),
});

export const SEARCH_OUTPUT = Type.Object({
  total: Type.Number(),
  hits: Type.Array(
    Type.Object({ ...PART_META.properties, score: Type.Number(), excerpt: Type.String() }),
  ),
  error: Type.Optional(Type.String()),
});

export const READ_OUTPUT = Type.Object({
  found: Type.Boolean(),
  parts: Type.Array(
    Type.Object({ ...PART_META.properties, text: Type.String(), truncated: Type.Boolean() }),
  ),
  truncated: Type.Boolean(),
});

type HistorySource = Static<typeof HISTORY_SOURCE>;
type PartMeta = Static<typeof PART_META>;
export type SearchData = Static<typeof SEARCH_OUTPUT>;
export type SearchHit = SearchData["hits"][number];
export type ReadData = Static<typeof READ_OUTPUT>;
type ReadPart = ReadData["parts"][number];

export type SearchOutput = {
  readonly text: string;
  readonly data: SearchData;
};

export type ReadOutput = {
  readonly text: string;
  readonly data: ReadData;
};

type PartFields = {
  readonly source: HistorySource;
  readonly text: string;
  readonly tool: string | undefined;
  readonly callId: string | undefined;
  readonly isError: boolean;
};

type Part = PartFields & {
  readonly entry: number;
  readonly id: string;
  readonly time: string;
  readonly lower: string;
};

type Block = {
  readonly first: number;
  readonly pieces: Array<string>;
  readonly starts: Array<number>;
  size: number;
  joined: string | undefined;
};

type Posting = {
  readonly word: string;
  readonly parts: Array<number>;
  readonly counts: Array<number>;
};

type CallPair = { readonly call?: Part; readonly result?: Part };

type HistoryIndex = {
  readonly entries: Array<SessionEntry>;
  readonly parts: Array<Part>;
  readonly partStart: Array<number>;
  readonly positions: Map<string, number>;
  readonly calls: Map<string, CallPair>;
  readonly blocks: Array<Block>;
  readonly vocabulary: Map<string, number>;
  readonly postings: Array<Posting>;
  readonly wordBlocks: Array<Block>;
  lastCompaction: number;
  lowerTotal: number;
};

type Query =
  | { readonly kind: "regex"; readonly regex: RegExp }
  | {
      readonly kind: "text";
      readonly terms: ReadonlyArray<string>;
      readonly phrases: ReadonlyArray<string>;
    };

type Scored = { readonly part: Part; readonly score: number };

type Mark = { readonly at: number; readonly key: string; readonly weight: number };

type TextContent = string | ReadonlyArray<{ readonly type: string; readonly text?: string }>;

const indexes = new WeakMap<SessionEntry, HistoryIndex>();

function contentText(content: TextContent): string {
  if (typeof content === "string") {
    return content;
  }

  return content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

function foldRuns(text: string): string {
  let folded = "";
  let run = "";

  for (const char of text) {
    if (char.toLowerCase().length === char.length) {
      run += char;
    } else {
      folded += `${run.toLowerCase()}${char}`;
      run = "";
    }
  }

  return `${folded}${run.toLowerCase()}`;
}

function fold(text: string): string {
  const lower = text.toLowerCase();

  return lower.length === text.length ? lower : foldRuns(text);
}

function plain(source: HistorySource, text: string): PartFields {
  return { source, text, tool: undefined, callId: undefined, isError: false };
}

function messageParts(message: SessionMessageEntry["message"]): ReadonlyArray<PartFields> {
  switch (message.role) {
    case "user": {
      return [plain("user", contentText(message.content))];
    }
    case "assistant": {
      return message.content.flatMap((block): Array<PartFields> => {
        if (block.type === "text") {
          return [plain("assistant", block.text)];
        }

        return block.type === "toolCall"
          ? [
              {
                source: "tool_call",
                text: JSON.stringify(block.arguments),
                tool: block.name,
                callId: block.id,
                isError: false,
              },
            ]
          : [];
      });
    }
    case "toolResult": {
      return [
        {
          source: "tool_result",
          text: contentText(message.content),
          tool: message.toolName,
          callId: message.toolCallId,
          isError: message.isError,
        },
      ];
    }
    case "bashExecution": {
      return (message.excludeFromContext ?? false)
        ? []
        : [plain("user_bash", `${message.command}\n${message.output}`)];
    }
    case "branchSummary":
    case "compactionSummary":
    case "custom":
    case "system": {
      break;
    }
  }

  return [];
}

function entryParts(entry: SessionEntry): ReadonlyArray<PartFields> {
  switch (entry.type) {
    case "message": {
      return messageParts(entry.message);
    }
    case "custom_message": {
      return [plain("custom", contentText(entry.content))];
    }
    case "compaction":
    case "branch_summary": {
      return [plain("summary", entry.summary)];
    }
    case "context_edit":
    case "custom":
    case "label":
    case "model_change":
    case "session_info":
    case "thinking_level_change":
    case "usage": {
      break;
    }
  }

  return [];
}

function newIndex(): HistoryIndex {
  return {
    entries: [],
    parts: [],
    partStart: [],
    positions: new Map(),
    calls: new Map(),
    blocks: [],
    vocabulary: new Map(),
    postings: [],
    wordBlocks: [],
    lastCompaction: -1,
    lowerTotal: 0,
  };
}

function addToBlocks(blocks: Array<Block>, number: number, piece: string): void {
  let block = blocks.at(-1);

  if (block === undefined || block.size >= BLOCK_CHARS) {
    block = { first: number, pieces: [], starts: [], size: 0, joined: undefined };
    blocks.push(block);
  }

  block.starts.push(block.size);
  block.pieces.push(piece);
  block.size += piece.length + 1;
  block.joined = undefined;
}

function indexWords(index: HistoryIndex, part: number, lower: string): void {
  const counts = new Map<string, number>();

  for (const word of lower.match(WORD) ?? []) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }

  for (const [word, count] of counts) {
    let id = index.vocabulary.get(word);

    if (id === undefined) {
      id = index.postings.length;
      index.vocabulary.set(word, id);
      index.postings.push({ word, parts: [], counts: [] });
      addToBlocks(index.wordBlocks, id, word);
    }

    index.postings[id]?.parts.push(part);
    index.postings[id]?.counts.push(count);
  }
}

function addPart(index: HistoryIndex, part: Part): void {
  const number = index.parts.length;
  index.parts.push(part);
  index.lowerTotal += part.lower.length;
  indexWords(index, number, part.lower);
  addToBlocks(index.blocks, number, part.lower);

  if (part.callId !== undefined) {
    const pair = index.calls.get(part.callId) ?? {};
    index.calls.set(
      part.callId,
      part.source === "tool_call" ? { ...pair, call: part } : { ...pair, result: part },
    );
  }
}

function appendEntry(index: HistoryIndex, entry: SessionEntry): void {
  const position = index.entries.length;
  index.entries.push(entry);
  index.partStart.push(index.parts.length);

  if (!index.positions.has(entry.id)) {
    index.positions.set(entry.id, position);
  }

  if (entry.type === "compaction") {
    index.lastCompaction = position;
  }

  for (const fields of entryParts(entry)) {
    addPart(index, {
      ...fields,
      entry: position,
      id: entry.id,
      time: entry.timestamp,
      lower: fold(fields.text),
    });
  }
}

function isPrefixOf(index: HistoryIndex, branch: ReadonlyArray<SessionEntry>): boolean {
  return (
    index.entries.length <= branch.length &&
    index.entries.every((entry, position) => entry === branch[position])
  );
}

function cachedIndex(branch: ReadonlyArray<SessionEntry>): HistoryIndex {
  const root = branch[0];

  if (root === undefined) {
    return newIndex();
  }

  const cached = indexes.get(root);

  if (cached !== undefined && isPrefixOf(cached, branch)) {
    return cached;
  }

  const fresh = newIndex();
  indexes.set(root, fresh);

  return fresh;
}

export function warmIndex(branch: ReadonlyArray<SessionEntry>, keepGoing: () => boolean): boolean {
  return indexFor(branch, keepGoing).entries.length === branch.length;
}

function indexFor(branch: ReadonlyArray<SessionEntry>, keepGoing?: () => boolean): HistoryIndex {
  const index = cachedIndex(branch);
  let entry = branch[index.entries.length];

  while (entry !== undefined) {
    if (keepGoing !== undefined && !keepGoing()) {
      break;
    }

    appendEntry(index, entry);
    entry = branch[index.entries.length];
  }

  return index;
}

function blockText(block: Block): string {
  block.joined ??= block.pieces.join(SEPARATOR);

  return block.joined;
}

function pieceAt(block: Block, from: number, at: number): number {
  let piece = from;

  while (piece < block.starts.length - 1 && (block.starts[piece + 1] ?? Infinity) <= at) {
    piece += 1;
  }

  return piece;
}

function pieceEnd(block: Block, piece: number): number {
  return (block.starts[piece] ?? 0) + (block.pieces[piece]?.length ?? 0);
}

function piecesContaining(blocks: ReadonlyArray<Block>, needle: string): Array<number> {
  const found: Array<number> = [];

  for (const block of blocks) {
    const text = blockText(block);
    let piece = 0;
    let at = text.indexOf(needle);

    while (at >= 0) {
      piece = pieceAt(block, piece, at);
      const end = pieceEnd(block, piece);

      if (at < end) {
        found.push(block.first + piece);
      }

      at = text.indexOf(needle, Math.max(end, at + 1));
    }
  }

  return found;
}

function countIn(text: string, needle: string): number {
  let count = 0;

  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
    count += 1;
  }

  return count;
}

function termHits(index: HistoryIndex, term: string): Array<{ part: number; count: number }> {
  const totals = new Map<number, number>();

  for (const id of piecesContaining(index.wordBlocks, term)) {
    const posting = index.postings[id];

    if (posting !== undefined) {
      const inWord = countIn(posting.word, term);
      for (const [k, part] of posting.parts.entries()) {
        totals.set(part, (totals.get(part) ?? 0) + inWord * (posting.counts[k] ?? 0));
      }
    }
  }

  return [...totals].map(([part, count]) => ({ part, count: Math.min(TERM_CAP, count) }));
}

function phraseParts(index: HistoryIndex, phrase: string): Array<number> {
  const runs = phrase.match(WORD);

  if (runs === null) {
    return piecesContaining(index.blocks, phrase).filter(
      (part) => index.parts[part]?.lower.includes(phrase) === true,
    );
  }

  let anchor = "";

  for (const run of runs) {
    if (run.length > anchor.length) {
      anchor = run;
    }
  }
  const candidates = new Set<number>();

  for (const id of piecesContaining(index.wordBlocks, anchor)) {
    for (const part of index.postings[id]?.parts ?? []) {
      candidates.add(part);
    }
  }

  return [...candidates].filter((part) => index.parts[part]?.lower.includes(phrase) === true);
}

function byScore(a: Scored, b: Scored): number {
  const difference = b.score - a.score;

  return difference === 0 ? b.part.entry - a.part.entry : difference;
}

function regexCount(regex: RegExp, text: string): number {
  const matches = text.matchAll(regex);
  let count = 0;

  while (count < REGEX_MATCH_CAP && matches.next().done !== true) {
    count += 1;
  }

  return count;
}

function regexRanking(index: HistoryIndex, regex: RegExp): Array<Scored> {
  return index.parts
    .flatMap((part) => {
      const count = regexCount(regex, part.text);

      return count > 0 ? [{ part, score: 1 + Math.log(count) }] : [];
    })
    .toSorted(byScore);
}

function textRanking(
  index: HistoryIndex,
  terms: ReadonlyArray<string>,
  phrases: ReadonlyArray<string>,
  byTermCount: boolean,
): Array<Scored> {
  const { parts } = index;
  const total = parts.length;
  const average = index.lowerTotal > 0 ? index.lowerTotal / total : 1;
  const idf = (frequency: number): number =>
    Math.log(1 + (total - frequency + 0.5) / (frequency + 0.5));
  const score = new Float64Array(total);
  const matched = new Int32Array(total);
  const touched: Array<number> = [];
  const touch = (part: number): void => {
    if (score[part] === 0 && matched[part] === 0) {
      touched.push(part);
    }
  };

  for (const term of terms) {
    const hits = termHits(index, term);
    const weight = idf(hits.length);

    for (const { part, count } of hits) {
      const norm = K1 * (1 - B + (B * (parts[part]?.lower.length ?? 0)) / average);
      touch(part);
      matched[part] = (matched[part] ?? 0) + 1;
      score[part] = (score[part] ?? 0) + weight * ((count * (K1 + 1)) / (count + norm));
    }
  }

  for (const phrase of phrases) {
    const found = phraseParts(index, phrase);
    const bonus = 2 * idf(found.length) + 1;

    for (const part of found) {
      touch(part);
      score[part] = (score[part] ?? 0) + bonus;
    }
  }

  return touched
    .toSorted((a, b) => a - b)
    .flatMap((number) => {
      const part = parts[number];
      const raw = score[number] ?? 0;

      if (part === undefined || raw <= 0) {
        return [];
      }

      const distinct = matched[number] ?? 0;
      if (byTermCount && distinct > 0) {
        return [{ part, score: distinct }];
      }

      const coverage = terms.length > 0 ? 0.5 + (0.5 * distinct) / terms.length : 1;

      return [{ part, score: raw * coverage }];
    })
    .toSorted(byScore);
}

function tokens(text: string): Array<string> {
  return [...new Set((fold(text).match(WORD) ?? []).filter((token) => token.length >= 2))];
}

function parseQuery(query: string): Query {
  const regex = REGEX_QUERY.exec(query.trim())?.groups;

  if (regex?.source !== undefined) {
    return {
      kind: "regex",
      regex: new RegExp(regex.source, `${(regex.flags ?? "").replaceAll(/[gy]/gu, "")}g`),
    };
  }

  const phrases: Array<string> = [];
  const rest = query.replaceAll(QUOTED, (_match, phrase: string) => {
    phrases.push(fold(phrase));

    return " ";
  });

  for (const chunk of rest.split(/\s+/u)) {
    if (NON_WORD.test(chunk) && chunk.length >= MIN_CHUNK_PHRASE) {
      phrases.push(fold(chunk));
    }
  }

  const whole = fold(query.replaceAll('"', "").trim());

  if (whole.includes(" ") && !phrases.includes(whole)) {
    phrases.push(whole);
  }

  return { kind: "text", terms: tokens(query.replaceAll('"', " ")), phrases };
}

function positions(text: string, needle: string): Array<number> {
  const found: Array<number> = [];

  for (
    let at = text.indexOf(needle);
    at >= 0 && found.length < MARK_CAP;
    at = text.indexOf(needle, at + needle.length)
  ) {
    found.push(at);
  }

  return found;
}

function marksIn(part: Part, query: Query): Array<Mark> {
  if (query.kind === "text") {
    return [
      ...query.phrases.flatMap((phrase) =>
        positions(part.lower, phrase).map((at) => ({ at, key: `"${phrase}`, weight: 3 })),
      ),
      ...query.terms.flatMap((term) =>
        positions(part.lower, term).map((at) => ({ at, key: term, weight: 1 })),
      ),
    ];
  }

  const marks: Array<Mark> = [];

  for (const match of part.text.matchAll(query.regex)) {
    marks.push({ at: match.index, key: match[0].toLowerCase(), weight: 1 });

    if (marks.length === REGEX_MATCH_CAP) {
      break;
    }
  }

  return marks;
}

function coverageOf(marks: ReadonlyArray<Mark>, start: number, end: number): number {
  const weights = new Map<string, number>();

  for (const mark of marks) {
    if (mark.at >= start && mark.at < end) {
      weights.set(mark.key, mark.weight);
    }
  }

  let sum = 0;

  for (const weight of weights.values()) {
    sum += weight;
  }

  return sum;
}

function flatten(text: string): string {
  return text.replaceAll(WHITESPACE, " ");
}

function splitsPair(text: string, offset: number): boolean {
  return (text.codePointAt(offset - 1) ?? 0) > 0xff_ff;
}

function sliceWithinCodePoints(text: string, start: number, end: number): string {
  return text.slice(start + Number(splitsPair(text, start)), end - Number(splitsPair(text, end)));
}

function excerpt(part: Part, query: Query, budget: number): string {
  const flat = flatten(part.text);

  if (flat.length <= budget) {
    return flat;
  }

  const marks = marksIn(part, query);
  const lead = Math.floor(budget * 0.35);
  let best = 0;
  let bestStart = 0;

  for (const mark of marks) {
    const start = Math.max(0, Math.min(part.text.length - budget, mark.at - lead));
    const covered = coverageOf(marks, start, start + budget);

    if (covered > best) {
      best = covered;
      bestStart = start;
    }
  }

  const end = Math.min(part.text.length, bestStart + budget);

  return `${bestStart > 0 ? "…" : ""}${flatten(sliceWithinCodePoints(part.text, bestStart, end))}${end < part.text.length ? "…" : ""}`;
}

function keptFrom(index: HistoryIndex): number {
  const compaction = index.entries[index.lastCompaction];

  if (compaction?.type !== "compaction") {
    return 0;
  }

  return index.positions.get(compaction.firstKeptEntryId) ?? index.lastCompaction;
}

function header(part: Part, kept: number): string {
  const when = part.time === "" ? "" : part.time.slice(0, 16).replace("T", " ");

  return `[${part.id}] ${part.source}${part.tool === undefined ? "" : `:${part.tool}`}${part.isError ? " (error)" : ""} ${when}${part.entry < kept ? " · before compaction" : ""}`;
}

function linkFor(index: HistoryIndex, part: Part): string {
  const pair = part.callId === undefined ? undefined : index.calls.get(part.callId);

  if (part.source === "tool_call" && pair?.result !== undefined) {
    return `\n  → result${pair.result.isError ? " (error)" : ""}: ${flatten(sliceWithinCodePoints(pair.result.text, 0, LINK_CHARS))}`;
  }

  if (part.source === "tool_result" && pair?.call !== undefined) {
    return `\n  ← call ${pair.call.tool ?? ""}: ${flatten(sliceWithinCodePoints(pair.call.text, 0, Math.floor(LINK_CHARS * 0.6)))}`;
  }

  return "";
}

function partMeta(part: Part, kept: number): PartMeta {
  const meta: PartMeta = {
    id: part.id,
    source: part.source,
    timestamp: part.time,
    beforeCompaction: part.entry < kept,
  };

  if (part.tool !== undefined) {
    meta.tool = part.tool;
  }

  if (part.isError) {
    meta.isError = true;
  }

  return meta;
}

function hitData(part: Part, kept: number, score: number, text: string): SearchHit {
  return {
    ...partMeta(part, kept),
    score,
    excerpt: text,
  };
}

function renderHits(
  index: HistoryIndex,
  query: Query,
  ranked: ReadonlyArray<Scored>,
  limit: number,
) {
  const kept = keptFrom(index);
  const rendered: Array<string> = [];
  const hits: Array<SearchHit> = [];
  const seen = new Set<string>();
  let used = 0;

  for (const { part, score } of ranked) {
    const budget = Math.min(
      EXCERPT_BUDGETS[rendered.length] ?? LATER_EXCERPT,
      OUTPUT_BUDGET - used,
    );

    if (rendered.length >= limit || budget < MIN_EXCERPT) {
      break;
    }

    const text = excerpt(part, query, budget);

    if (!seen.has(text)) {
      seen.add(text);
      const hit = `${header(part, kept)}\n  ${text}${linkFor(index, part)}`;
      rendered.push(hit);
      hits.push(hitData(part, kept, score, text));
      used += hit.length;
    }
  }

  return { rendered, hits };
}

function queryOrError(query: string): Query | string {
  try {
    return parseQuery(query);
  } catch (error) {
    return `Invalid regex: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function executingPart(index: HistoryIndex, toolCallId: string | undefined): Part | undefined {
  let id = toolCallId;
  while (id !== undefined) {
    const pair = index.calls.get(id);
    if (pair?.call && pair.call.entry > (pair.result?.entry ?? -1)) {
      return pair.call;
    }
    const parent = id.replace(/\/\d+$/u, "");
    id = parent === id ? undefined : parent;
  }
  return undefined;
}

export function searchHistoryOutput(
  branch: ReadonlyArray<SessionEntry>,
  params: {
    readonly query: string;
    readonly limit?: number | undefined;
    readonly priorUserOnly?: boolean | undefined;
  },
  currentCallId?: string,
): SearchOutput {
  const query = queryOrError(params.query);

  if (typeof query === "string") {
    return { text: query, data: { total: 0, hits: [], error: query } };
  }

  if (query.kind === "text" && query.terms.length === 0 && query.phrases.length === 0) {
    return { text: "Empty query.", data: { total: 0, hits: [], error: "Empty query." } };
  }

  const index = indexFor(branch);
  const priorUserOnly = params.priorUserOnly === true;
  const matches =
    query.kind === "regex"
      ? regexRanking(index, query.regex)
      : textRanking(
          index,
          query.terms,
          query.phrases,
          priorUserOnly && /^[\p{L}\p{N}_\s]+$/u.test(params.query),
        );

  let ranked = matches;
  if (priorUserOnly) {
    const kept = keptFrom(index);
    ranked = matches.filter(({ part }) => part.source === "user" && part.entry < kept);
  } else {
    const current = executingPart(index, currentCallId);
    if (current) {
      ranked = matches.filter(({ part }) => part !== current);
    }
  }

  if (ranked.length === 0) {
    return {
      text: priorUserOnly
        ? "No matching user messages before compaction. Omit priorUserOnly to search the whole branch."
        : `No matches for ${JSON.stringify(params.query)}. Try other keywords.`,
      data: { total: 0, hits: [] },
    };
  }

  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(params.limit ?? DEFAULT_LIMIT)));
  const { rendered, hits } = renderHits(index, query, ranked, limit);

  return {
    text: `${ranked.length} matching parts; top ${rendered.length} by relevance:\n\n${rendered.join("\n\n")}`,
    data: { total: ranked.length, hits },
  };
}

function neighbours(value: number | undefined, fallback: number): number {
  const wanted = value ?? fallback;

  return Number.isFinite(wanted)
    ? Math.floor(Math.min(MAX_NEIGHBOURS, Math.max(0, wanted)))
    : fallback;
}

export function readHistoryOutput(
  branch: ReadonlyArray<SessionEntry>,
  params: {
    readonly id: string;
    readonly before?: number | undefined;
    readonly after?: number | undefined;
  },
): ReadOutput {
  const index = indexFor(branch);
  const at = index.positions.get(params.id);

  if (at === undefined) {
    return {
      text: `No entry with id ${params.id} on this branch.`,
      data: { found: false, parts: [], truncated: false },
    };
  }

  const from = Math.max(0, at - neighbours(params.before, 0));
  const to = Math.min(index.entries.length - 1, at + neighbours(params.after, DEFAULT_AFTER));
  const kept = keptFrom(index);
  const slice = index.parts.slice(
    index.partStart[from] ?? index.parts.length,
    index.partStart[to + 1] ?? index.parts.length,
  );
  const parts: Array<ReadPart> = [];
  const rendered: Array<string> = [];

  for (const part of slice) {
    const body = sliceWithinCodePoints(part.text, 0, READ_PART_CHARS);
    const cut = part.text.length - body.length;
    parts.push({
      ...partMeta(part, kept),
      text: body,
      truncated: cut > 0,
    });
    rendered.push(`${header(part, kept)}\n${cut > 0 ? `${body} …[${cut} chars cut]` : body}`);
  }

  const joined = rendered.join("\n\n");
  const truncated = joined.length > READ_TOTAL_CHARS;
  const text = truncated
    ? `${sliceWithinCodePoints(joined, 0, READ_TOTAL_CHARS)}\n…[truncated at ${READ_TOTAL_CHARS} characters]`
    : joined;

  return { text, data: { found: true, parts, truncated } };
}
