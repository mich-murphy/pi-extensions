import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import type { Static, TSchema } from "typebox";
import { onOffCommand } from "../shared/on-off-command.ts";
import type { OnOffCommand } from "../shared/on-off-command.ts";
import { readHistoryOutput, searchHistoryOutput, warmIndex } from "./history.ts";
import type { ReadData, SearchData } from "./history.ts";

const SEARCH_TOOL = "search_history";
const READ_TOOL = "read_history";
const HISTORY_NAMESPACE = {
  name: "history",
  description: "Search and read entries from the current session's branch history.",
} as const;
const TOOL_NAMES: ReadonlyArray<string> = [SEARCH_TOOL, READ_TOOL];
const SETTING_TYPE = "pi-search-toggle";
const WARM_SLICE_MS = 8;
const UNSAVED_NOTE =
  " Saving it failed, so it lasts only until this session is reloaded or reopened.";
const PENDING_NOTE = " The search tools appear after the first compaction.";

const SEARCH_PARAMETERS = Type.Object({
  query: Type.String({ description: 'Keywords with optional "phrases", or /regex/flags' }),
  limit: Type.Optional(Type.Number({ description: "Maximum hits (default 6)" })),
  priorUserOnly: Type.Optional(
    Type.Boolean({
      description:
        "Search only user messages summarized away by compaction. Plain keywords favor more distinct matches, then newer messages.",
    }),
  ),
});

const READ_PARAMETERS = Type.Object({
  id: Type.String({ description: "Entry id from search_history" }),
  before: Type.Optional(Type.Number({ description: "Entries before (max 10)" })),
  after: Type.Optional(Type.Number({ description: "Entries after (max 10)" })),
});

const HISTORY_SOURCE = Type.Union([
  Type.Literal("user"),
  Type.Literal("assistant"),
  Type.Literal("tool_call"),
  Type.Literal("tool_result"),
  Type.Literal("user_bash"),
  Type.Literal("custom"),
  Type.Literal("summary"),
]);

const SEARCH_OUTPUT = Type.Object({
  total: Type.Number(),
  hits: Type.Array(
    Type.Object({
      id: Type.String(),
      source: HISTORY_SOURCE,
      tool: Type.Optional(Type.String()),
      isError: Type.Optional(Type.Boolean()),
      timestamp: Type.String(),
      beforeCompaction: Type.Boolean(),
      score: Type.Number(),
      excerpt: Type.String(),
    }),
  ),
  error: Type.Optional(Type.String()),
});

const READ_OUTPUT = Type.Object({
  found: Type.Boolean(),
  parts: Type.Array(
    Type.Object({
      id: Type.String(),
      source: HISTORY_SOURCE,
      tool: Type.Optional(Type.String()),
      isError: Type.Optional(Type.Boolean()),
      timestamp: Type.String(),
      beforeCompaction: Type.Boolean(),
      text: Type.String(),
      truncated: Type.Boolean(),
    }),
  ),
  truncated: Type.Boolean(),
});

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const SavedSetting = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  sessionId: Schema.String,
});

export type SavedSetting = typeof SavedSetting.Type;

const isSavedSetting = Schema.is(SavedSetting);

export type BranchContext = {
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">;
};

export type SessionContext = {
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getBranch" | "getEntries" | "getSessionId"
  >;
};

export type CommandContext = SessionContext & {
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
};

export type ToolResult<Structured extends SearchData | ReadData = SearchData | ReadData> = {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: undefined;
  readonly structuredContent: Structured;
};

export type HistoryTool<
  Parameters extends TSchema,
  Output extends TSchema = TSchema,
  Structured extends SearchData | ReadData = SearchData | ReadData,
> = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Parameters;
  readonly outputSchema: Output;
  readonly namespace: typeof HISTORY_NAMESPACE;
  readonly annotations: typeof READ_ONLY;
  readonly defaultActive: false;
  readonly execute: (
    toolCallId: string,
    params: Static<Parameters>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: BranchContext,
  ) => Promise<ToolResult<Structured>>;
};

export type Handler = (event: unknown, ctx: SessionContext) => void;

export type SearchRegistration = {
  readonly registerTool: <
    Parameters extends TSchema,
    Output extends TSchema = TSchema,
    Structured extends SearchData | ReadData = SearchData | ReadData,
  >(
    tool: HistoryTool<Parameters, Output, Structured>,
  ) => void;
  readonly registerCommand: (name: string, options: OnOffCommand<CommandContext>) => void;
  readonly appendEntry: (customType: string, data: SavedSetting) => void;
  readonly on: ((name: "session_start", handler: Handler) => void) &
    ((name: "session_compact", handler: Handler) => void) &
    ((name: "session_tree", handler: Handler) => void) &
    ((name: "session_shutdown", handler: Handler) => void);
  readonly getActiveTools: () => Array<string>;
  readonly setActiveTools: (names: Array<string>) => void;
};

export type Scheduler = {
  readonly now: () => number;
  readonly defer: (task: () => void) => void;
};

function result<Structured extends SearchData | ReadData>(output: {
  readonly text: string;
  readonly data: Structured;
}): ToolResult<Structured> {
  return {
    content: [{ type: "text", text: output.text }],
    details: undefined,
    structuredContent: output.data,
  };
}

function savedSetting(ctx: SessionContext): boolean | undefined {
  const sessionId = ctx.sessionManager.getSessionId();

  return ctx.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" &&
      entry.customType === SETTING_TYPE &&
      isSavedSetting(entry.data) &&
      entry.data.sessionId === sessionId
        ? [entry.data.enabled]
        : [],
    )
    .at(-1);
}

function hasCompaction(ctx: BranchContext): boolean {
  return ctx.sessionManager.getBranch().some((entry) => entry.type === "compaction");
}

function backgroundWarmer(scheduler: Scheduler) {
  let generation = 0;

  return {
    start: (ctx: BranchContext): void => {
      generation += 1;
      const mine = generation;
      const slice = (): void => {
        if (mine !== generation) {
          return;
        }

        const deadline = scheduler.now() + WARM_SLICE_MS;

        if (!warmIndex(ctx.sessionManager.getBranch(), () => scheduler.now() < deadline)) {
          scheduler.defer(slice);
        }
      };
      scheduler.defer(slice);
    },
    stop: (): void => {
      generation += 1;
    },
  };
}

function registerTools(pi: SearchRegistration): void {
  pi.registerTool({
    name: SEARCH_TOOL,
    label: "Search history",
    description:
      "Look up details missing after compaction. If the visible conversation or summary already answers the question, including that a decision is still pending, answer directly without searching. Results are ranked and the top hit shows a long excerpt: if they contain what you need, stop; do not search again or call read_history to confirm. Put alternative keywords in one query (ledger appendEvent TypeError). Quote part of a query to boost a phrase. Use /regex/flags to require a match. Scans are global, not sticky.",
    parameters: SEARCH_PARAMETERS,
    outputSchema: SEARCH_OUTPUT,
    namespace: HISTORY_NAMESPACE,
    annotations: READ_ONLY,
    defaultActive: false,
    execute: async (toolCallId, params, _signal, _onUpdate, ctx) =>
      result(searchHistoryOutput(ctx.sessionManager.getBranch(), params, toolCallId)),
  });

  pi.registerTool({
    name: READ_TOOL,
    label: "Read history",
    description:
      "Read around an entry ID from search_history only if the excerpt is insufficient. Long results can be truncated.",
    parameters: READ_PARAMETERS,
    outputSchema: READ_OUTPUT,
    namespace: HISTORY_NAMESPACE,
    annotations: READ_ONLY,
    defaultActive: false,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) =>
      result(readHistoryOutput(ctx.sessionManager.getBranch(), params)),
  });
}

export function registerSearch(pi: SearchRegistration, scheduler: Scheduler): void {
  const warmer = backgroundWarmer(scheduler);
  let enabled = true;
  let declared = false;
  let unsaved = false;

  const sync = (_event: unknown, ctx: SessionContext): void => {
    declared = enabled && hasCompaction(ctx);
    const active = pi.getActiveTools();
    const next = declared
      ? [...active, ...TOOL_NAMES.filter((name) => !active.includes(name))]
      : active.filter((name) => !TOOL_NAMES.includes(name));

    if (next.length !== active.length) {
      pi.setActiveTools(next);
    }

    if (declared) {
      warmer.start(ctx);
    } else {
      warmer.stop();
    }
  };

  registerTools(pi);

  pi.on("session_start", (event, ctx) => {
    enabled = savedSetting(ctx) ?? true;
    sync(event, ctx);
  });
  pi.on("session_compact", sync);
  pi.on("session_tree", sync);
  pi.on("session_shutdown", warmer.stop);

  pi.registerCommand(
    "search",
    onOffCommand<CommandContext>({
      name: "search",
      label: "History search",
      description: "Turn searching this session's history after compaction on or off",
      enabled: () => enabled,
      apply: (next, ctx) => {
        enabled = next;

        try {
          pi.appendEntry(SETTING_TYPE, {
            version: 1,
            enabled: next,
            sessionId: ctx.sessionManager.getSessionId(),
          });
          unsaved = false;
        } catch {
          unsaved = true;
        }

        sync(undefined, ctx);
      },
      note: (next) => `${next && !declared ? PENDING_NOTE : ""}${unsaved ? UNSAVED_NOTE : ""}`,
    }),
  );
}
