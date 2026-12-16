import type { SessionEntry, ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { appendEvent } from "./ledger.ts";
import type { Clock } from "./ledger.ts";
import type { OwnerSources, ToolSource } from "./owner.ts";
import { searchBuild, add, emptyCounts } from "./search-build.ts";
import type { Counts } from "./search-build.ts";

const SEARCH_HISTORY = "search_history";

const Hit = Schema.Struct({
  id: Schema.String,
  source: Schema.Literals([
    "user",
    "assistant",
    "tool_call",
    "tool_result",
    "user_bash",
    "custom",
    "summary",
  ]),
  tool: Schema.optionalKey(Schema.String),
});
const decodeResult = Schema.decodeUnknownOption(
  Schema.Struct({
    structuredContent: Schema.Struct({
      total: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
      hits: Schema.Array(Hit),
      error: Schema.optionalKey(Schema.String),
    }),
  }),
);

function searchEntry(tools: ReadonlyArray<ToolSource>): string | undefined {
  const candidates = tools.filter(({ name }) => name === SEARCH_HISTORY);
  const [tool] = candidates;

  return candidates.length === 1 && tool?.namespace?.name === "history"
    ? tool.sourceInfo.path
    : undefined;
}

function currentEntry(branch: ReadonlyArray<SessionEntry>, callId: string): string | undefined {
  const entry = branch.findLast(
    (candidate) => candidate.type === "message" && candidate.message.role === "assistant",
  );

  if (entry?.type !== "message" || entry.message.role !== "assistant") {
    return undefined;
  }

  const calls = entry.message.content.flatMap((part) =>
    part.type === "toolCall" && part.name === SEARCH_HISTORY ? [part.id] : [],
  );

  return calls.length === 1 && calls[0] === callId ? entry.id : undefined;
}

function validHits(total: number, hits: ReadonlyArray<typeof Hit.Type>): boolean {
  return (
    hits.length <= total &&
    (total === 0 || hits.length > 0) &&
    hits.every(
      (hit) =>
        (hit.source !== "tool_call" && hit.source !== "tool_result") || hit.tool !== undefined,
    )
  );
}

function classify(event: ToolExecutionEndEvent, entry: string): Counts | undefined {
  const result = Option.getOrUndefined(decodeResult(event.result))?.structuredContent;

  if (event.isError || result === undefined || !validHits(result.total, result.hits)) {
    return { ...emptyCounts(), unknown: 1 };
  }

  if (result.error !== undefined) {
    return undefined;
  }

  const self = result.hits.some(
    (hit) => hit.id === entry && hit.source === "tool_call" && hit.tool === SEARCH_HISTORY,
  );
  const other = result.hits.some(
    (hit) => hit.tool !== SEARCH_HISTORY && hit.tool !== "read_history",
  );

  return {
    failures: Number(self),
    successes: Number(!self),
    unknown: 0,
    withOtherMaterial: Number(other),
  };
}

export function createSearchOutcomes(
  pi: OwnerSources,
  ledger: string,
  piVersion: string,
  clock?: Clock,
) {
  type Deployment = { entry: string; build?: string };
  let deployment: Deployment | undefined;
  let pending: Counts | undefined;
  let dropped = 0;

  const start = async (enabled = true): Promise<void> => {
    deployment = undefined;
    pending = undefined;
    const entry = enabled ? searchEntry(pi.getAllTools()) : undefined;
    if (entry === undefined) {
      return;
    }

    const current: Deployment = { entry };
    deployment = current;
    const build = await searchBuild(entry);
    if (build !== undefined) {
      current.build = build;
    }
  };

  const observe = (
    event: ToolExecutionEndEvent,
    branch: () => ReadonlyArray<SessionEntry> | undefined,
  ): void => {
    if (
      deployment?.build === undefined ||
      event.toolName !== SEARCH_HISTORY ||
      event.parentToolCallId !== undefined ||
      event.durationMs === undefined
    ) {
      return;
    }

    const entry = currentEntry(branch() ?? [], event.toolCallId);
    const counts = entry === undefined ? undefined : classify(event, entry);

    if (counts !== undefined) {
      pending = add(pending ?? emptyCounts(), counts);
    }
  };

  const flush = async (): Promise<void> => {
    const known = deployment;
    const batch = pending;
    pending = undefined;
    if (known?.build === undefined || batch === undefined) {
      return;
    }

    const count = batch.failures + batch.successes + batch.unknown;
    const entry = searchEntry(pi.getAllTools());
    if (entry !== known.entry || (await searchBuild(entry)) !== known.build) {
      if (deployment === known) {
        deployment = undefined;
        dropped += count;
      }
      return;
    }

    if (deployment !== known) {
      return;
    }
    try {
      await appendEvent(
        ledger,
        { type: "search-outcome", piVersion, build: known.build, ...batch },
        clock,
      );
    } catch {
      dropped += count;
    }
  };

  const note = (): string =>
    dropped === 0 ? "" : ` Could not verify or confirm writing ${dropped} search outcomes.`;

  return { start, observe, flush, note };
}
