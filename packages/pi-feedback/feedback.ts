import { writeSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import type {
  AgentEndEvent,
  AgentToolUpdateCallback,
  EntryRenderOptions,
  ExtensionContext,
  MessageEndEvent,
  SessionCompactEvent,
  SessionStartEvent,
  Theme,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { Option, Schema } from "effect";
import type { Types } from "effect";
import { Type } from "typebox";
import type { Static } from "typebox";
import { isParallelBatch, isReadOnlyTool } from "./batch.ts";
import type { BatchCall } from "./batch.ts";
import { createCallCounter } from "./calls.ts";
import { groupId, reportFingerprint, signalFingerprint, userFingerprint } from "./fingerprint.ts";
import { createFooter } from "./footer.ts";
import type { FooterContext, LedgerReader } from "./footer.ts";
import {
  appendEvent,
  canRecordSessionId,
  cleanLedgerText,
  IMPACTS,
  KINDS,
  readLedger,
  recordableCallIds,
} from "./ledger.ts";
import type { Clock, EventDraft, RecordEvent, Report, Signal } from "./ledger.ts";
import { createNestedTracker } from "./nested.ts";
import { FEEDBACK_OUTPUT } from "./output.ts";
import { createAttribution, UNATTRIBUTED } from "./owner.ts";
import type { Attribution, ToolSource } from "./owner.ts";
import { createAreas, FIXED_AREAS, PI_AREA, sameAreas } from "./report-area.ts";
import type { AreaCommand } from "./report-area.ts";
import { createRunFailures } from "./run-failures.ts";
import type { RunFailure } from "./run-failures.ts";
import { createSearchOutcomes } from "./search-outcomes.ts";
import { registerFeedbackToggle } from "./toggle.ts";
import type {
  FeedbackCommandContext,
  FeedbackExposure,
  ToggleRegistration,
  ToggleSessionContext,
} from "./toggle.ts";

const FEEDBACK_TOOL = "harness_feedback";
const FEEDBACK_NOTE_TYPE = "feedback-report";

const SHORT_TEXT = 200;
const LONG_TEXT = 1000;

const AREA_DESCRIPTION =
  "Which part of the harness: the extension package that provides the tool or command, pi for Pi's built-in tools, commands, CLI and codemode, mcp:<server> for an MCP server, instructions for AGENTS.md, skills, prompt templates and context files, or environment for the shell, TMPDIR and checkout setup.";

const feedbackParameters = (areas: ReadonlyArray<string>) =>
  Type.Object({
    kind: StringEnum(KINDS, { description: "What went wrong." }),
    area: StringEnum(areas, { description: AREA_DESCRIPTION }),
    component: Type.String({
      minLength: 1,
      maxLength: SHORT_TEXT,
      description:
        "The specific tool, command, file or setting within the area, such as edit, /skills or AGENTS.md.",
    }),
    summary: Type.String({ minLength: 1, maxLength: SHORT_TEXT, description: "One line." }),
    expected: Type.String({ maxLength: LONG_TEXT, description: "What you expected to happen." }),
    actual: Type.String({
      minLength: 1,
      maxLength: LONG_TEXT,
      description: "What actually happened: the error, output or behaviour you saw.",
    }),
    workaround: Type.Optional(
      Type.String({ maxLength: LONG_TEXT, description: "What you did instead, if anything." }),
    ),
    impact: StringEnum(IMPACTS, { description: "Whether it stopped the task or only slowed it." }),
  });

export type FeedbackParameters = ReturnType<typeof feedbackParameters>;

export type FeedbackParams = Static<FeedbackParameters>;

export type FeedbackDetails =
  | { readonly status: "recorded"; readonly group: string; readonly owner: string }
  | { readonly status: "duplicate" | "off" | "failed" };

export type FeedbackResult = {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: FeedbackDetails;
  readonly structuredContent: FeedbackDetails;
  readonly isError?: boolean;
};

export type FeedbackContext = {
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getHeader" | "getSessionId"> &
    Partial<Pick<ExtensionContext["sessionManager"], "getBranch">>;
  readonly model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id"> | undefined;
};

export type FeedbackTool = {
  readonly name: string;
  readonly exposure?: FeedbackExposure;
  readonly label: string;
  readonly description: string;
  readonly promptSnippet: string;
  readonly promptGuidelines: Array<string>;
  readonly parameters: FeedbackParameters;
  readonly outputSchema: typeof FEEDBACK_OUTPUT;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly execute: (
    toolCallId: string,
    params: FeedbackParams,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<FeedbackDetails> | undefined,
    ctx: FeedbackContext,
  ) => Promise<FeedbackResult>;
};

export type FeedbackNote = {
  readonly group: string;
  readonly owner: string;
  readonly summary: string;
};

export type NoteRenderer = (
  entry: { readonly data?: unknown },
  options: EntryRenderOptions,
  theme: Pick<Theme, "fg">,
) => Component | undefined;

export type FeedbackRegistration = {
  readonly registerTool: (tool: FeedbackTool) => void;
  readonly registerEntryRenderer: (customType: string, renderer: NoteRenderer) => void;
  readonly registerCommand: ToggleRegistration["registerCommand"];
  readonly on: ((
    name: "session_start",
    handler: (
      event: SessionStartEvent,
      ctx: ToggleSessionContext & FooterContext,
    ) => void | Promise<void>,
  ) => void) &
    ToggleRegistration["on"] & {
      (name: "tool_execution_start", handler: (event: ToolExecutionStartEvent) => void): void;
      (
        name: "tool_execution_end",
        handler: (event: ToolExecutionEndEvent, ctx: FeedbackContext) => Promise<void>,
      ): void;
      (name: "message_end", handler: (event: Pick<MessageEndEvent, "message">) => void): void;
      (name: "session_shutdown", handler: () => Promise<void>): void;
      (name: "agent_end", handler: (event: Pick<AgentEndEvent, "type">) => Promise<void>): void;
      (name: "before_agent_start", handler: () => void): void;
      (name: "session_compact", handler: (event: Pick<SessionCompactEvent, "type">) => void): void;
    };
  readonly appendEntry: ToggleRegistration["appendEntry"] &
    ((customType: string, data: FeedbackNote) => void);
  readonly getAllTools: () => ReadonlyArray<ToolSource>;
  readonly getCommands: () => ReadonlyArray<AreaCommand>;
  readonly getPendingNamespaces: () => ReadonlyArray<{
    readonly namespace: { readonly name: string };
  }>;
  readonly getActiveTools: () => Array<string>;
  readonly setActiveTools: (names: Array<string>) => void;
};

export type FeedbackDependencies = {
  readonly ledger: string;
  readonly packagesDir: string;
  readonly ownPackages: ReadonlyArray<string>;
  readonly agentDir: string;
  readonly home: string;
  readonly piVersion: string;
  readonly clock?: Clock;
  readonly compact?: () => Promise<void>;
  readonly read?: LedgerReader;
  readonly writeWarning?: (text: string) => void;
  readonly triage?: (
    model: string | undefined,
  ) => Promise<{ readonly code: number; readonly text: string }>;
};

const decodeNote = Schema.decodeUnknownOption(
  Schema.Struct({ group: Schema.String, owner: Schema.String, summary: Schema.String }),
);

function result(text: string, details: FeedbackDetails, isError = false): FeedbackResult {
  const response: Types.Mutable<FeedbackResult> = {
    content: [{ type: "text", text }],
    details,
    structuredContent: details,
  };

  if (isError) {
    response.isError = isError;
  }

  return response;
}

const isTextPart = Schema.is(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));

const decodeToolResult = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.Array(Schema.Unknown),
    structuredContent: Schema.optionalKey(Schema.Unknown),
  }),
);

function readToolResult(toolResult: unknown) {
  const decoded = decodeToolResult(toolResult);

  if (Option.isNone(decoded)) {
    return { error: "", structuredContent: undefined };
  }

  const { content, structuredContent } = decoded.value;
  const error = content.flatMap((part) => (isTextPart(part) ? [part.text] : [])).join("\n");

  return { error, structuredContent };
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

async function withPathFact(
  attribution: Attribution,
  paths: ReadonlyArray<string>,
): Promise<Attribution> {
  if (attribution.evidence === undefined || paths.length === 0) {
    return attribution;
  }

  const found = await Promise.all(paths.map(async (path) => exists(path)));

  return { ...attribution, pathExisted: found.every(Boolean) };
}

type SessionFacts = Pick<RecordEvent, "session" | "parentOrSelf">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SESSION_FILENAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_(?<id>.+)\.jsonl$/u;

function sessionFacts(manager: FeedbackContext["sessionManager"]): SessionFacts {
  const session = manager.getSessionId();
  const header = manager.getHeader();

  if (header?.id !== session) {
    return { session };
  }

  const parent: unknown = header.parentSession;
  let id: string | undefined;

  if (parent === undefined) {
    id = session;
  } else if (typeof parent === "string") {
    const filename = parent.split(/[/\\]/u).at(-1) ?? "";
    const candidate = SESSION_FILENAME.exec(filename)?.groups?.id ?? parent;

    if (UUID.test(candidate)) {
      id = candidate;
    }
  }

  return id !== undefined && canRecordSessionId(id) ? { session, parentOrSelf: id } : { session };
}

function modelName(ctx: FeedbackContext): string | undefined {
  return ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`;
}

function modelOf(ctx: FeedbackContext): { model?: string } {
  const model = modelName(ctx);

  return model === undefined ? {} : { model };
}

type LinkedReport = {
  readonly session: string;
  readonly area: string;
  readonly component: string;
  readonly owner: string;
};

function linkedCalls(
  failures: ReadonlyArray<RunFailure>,
  report: LinkedReport,
  ownPackages: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const component = report.component.trim().toLowerCase();
  const matches = failures.filter(
    (failure) =>
      failure.session === report.session &&
      (failure.area === report.area ||
        (report.owner !== UNATTRIBUTED && failure.owner === report.owner)),
  );
  const sameTool = matches.filter((failure) => failure.tool.toLowerCase() === component);
  const candidates =
    sameTool.length === 0 && ownPackages.includes(report.area) ? matches : sameTool;

  const ids = new Set(recordableCallIds(candidates.map(({ toolCallId }) => toolCallId)));
  const named = failures.filter(
    (failure) =>
      candidates.includes(failure) ||
      (failure.session === report.session && ids.has(failure.toolCallId)),
  );

  return new Set(named.map((failure) => failure.group)).size === 1 ? [...ids] : [];
}

function recordProvenance(
  draft: Types.Mutable<
    Pick<Report | Signal, "ownerDir" | "evidence" | "pathExisted" | "piVersion" | "model">
  >,
  ctx: FeedbackContext,
  piVersion: string,
  attribution: Attribution,
): void {
  if (attribution.ownerDir !== undefined) {
    draft.ownerDir = attribution.ownerDir;
  }

  if (attribution.evidence !== undefined) {
    draft.evidence = attribution.evidence;
  }

  if (attribution.pathExisted !== undefined) {
    draft.pathExisted = attribution.pathExisted;
  }

  draft.piVersion = piVersion;
  const model = modelName(ctx);

  if (model !== undefined) {
    draft.model = model;
  }
}

function reportDraft(
  ctx: FeedbackContext,
  piVersion: string,
  params: FeedbackParams,
  record: {
    session: SessionFacts;
    fingerprint: string;
    attribution: Attribution;
    toolCallIds: ReadonlyArray<string>;
  },
): EventDraft {
  type ReportDraft = Extract<EventDraft, { type: "report" }>;

  const report: Types.Mutable<ReportDraft> = {
    type: "report",
    ...record.session,
    owner: record.attribution.owner,
    fingerprint: record.fingerprint,
    kind: params.kind,
    area: params.area,
    component: params.component,
    summary: params.summary,
    expected: params.expected,
    actual: params.actual,
    impact: params.impact,
  };

  if (params.workaround !== undefined) {
    report.workaround = params.workaround;
  }

  if (record.toolCallIds.length > 0) {
    report.toolCallIds = record.toolCallIds;
  }

  recordProvenance(report, ctx, piVersion, record.attribution);

  return report;
}

function signalDraft(
  ctx: FeedbackContext,
  piVersion: string,
  attribution: Attribution,
  failure: {
    session: SessionFacts;
    tool: string;
    error: string;
    ordered: boolean;
    toolCallId: string;
  },
): EventDraft {
  type SignalDraft = Extract<EventDraft, { type: "signal" }>;

  const { session, tool, error, ordered, toolCallId } = failure;

  const signal: Types.Mutable<SignalDraft> = {
    type: "signal",
    ...session,
    owner: attribution.owner,
    fingerprint: signalFingerprint(tool, error),
    tool,
    error,
  };

  if (ordered) {
    signal.cause = "parallel-batch";
  }

  signal.toolCallId = toolCallId;

  recordProvenance(signal, ctx, piVersion, attribution);

  return signal;
}

function userDraft(
  ctx: FeedbackContext,
  piVersion: string,
  reason: string,
  record: { session: SessionFacts; toolCallIds: ReadonlyArray<string> },
): EventDraft {
  type UserDraft = Extract<EventDraft, { type: "user" }>;

  const draft: Types.Mutable<UserDraft> = {
    type: "user",
    ...record.session,
    owner: UNATTRIBUTED,
    fingerprint: userFingerprint(cleanLedgerText(reason)),
    reason,
    piVersion,
    ...modelOf(ctx),
  };

  if (record.toolCallIds.length > 0) {
    draft.toolCallIds = record.toolCallIds;
  }

  return draft;
}

function groupsOf(
  failures: ReadonlyArray<RunFailure>,
  saved: { readonly session: string; readonly toolCallIds?: ReadonlyArray<string> },
): ReadonlyArray<string> {
  const ids = new Set(saved.toolCallIds);
  const groups = failures.flatMap((failure) =>
    failure.session === saved.session && ids.has(failure.toolCallId) ? [failure.group] : [],
  );

  return [...new Set(groups)].toSorted((a, b) => Number(a > b) - Number(a < b));
}

function userNotice(groups: ReadonlyArray<string>, own: string, recording: boolean): string {
  const where =
    groups.length === 0
      ? `group ${own}. No failed tool calls in this run to link it to`
      : `${groups.length === 1 ? "group" : "groups"} ${groups.join(", ")}, with the failed tool calls of this run`;
  const off = recording ? "" : " Recording stays off.";

  return `Feedback recorded in ${where}.${off}`;
}

function toolCallsOf(message: MessageEndEvent["message"]): ReadonlyArray<BatchCall> | undefined {
  if (message.role !== "assistant") {
    return undefined;
  }

  return message.content.flatMap((part) =>
    part.type === "toolCall" ? [{ id: part.id, name: part.name, args: part.arguments }] : [],
  );
}

function renderNote(note: FeedbackNote, theme: Pick<Theme, "fg">): Component {
  return new Text(
    `${theme.fg("accent", "Harness feedback filed")} ${theme.fg("muted", `(${note.owner}, ${note.group})`)} ${note.summary}`,
    1,
    0,
  );
}

function reportKey(fingerprint: string, summary: string): string {
  return `${fingerprint}\n${summary.trim().toLowerCase()}`;
}

async function savedReportKeys(ledger: string, session: string): Promise<Set<string>> {
  const { events } = await readLedger(ledger);
  const keys = new Set<string>();

  for (const event of events) {
    if (event.type === "report" && event.session === session) {
      keys.add(reportKey(event.fingerprint, event.summary));
    }
  }

  return keys;
}

function reportFailure(error: unknown): FeedbackResult {
  const reason = error instanceof Error ? error.message : String(error);

  return result(`Could not record the feedback: ${reason}`, { status: "failed" }, true);
}

function unconfirmedCallBatches(batches: number): string {
  return `${batches} tool-call count ${batches === 1 ? "batch" : "batches"} could not be confirmed`;
}

function writeStderr(text: string): void {
  writeSync(2, text);
}

function warnUnconfirmed(write: (text: string) => void, batches: number, ledger: string): boolean {
  try {
    write(`pi-feedback: ${unconfirmedCallBatches(batches)} in ${ledger}.\n`);
    return true;
  } catch {
    return false;
  }
}

export function registerFeedback(
  pi: FeedbackRegistration,
  dependencies: FeedbackDependencies,
): void {
  const { ledger, piVersion, clock } = dependencies;

  const areas = createAreas(pi, dependencies);
  const owners = createAttribution(pi, dependencies, areas);
  let areaList: ReadonlyArray<string> = FIXED_AREAS;
  const readOnly = (name: string): boolean => isReadOnlyTool(owners.toolNamed(name));
  let batch: ReadonlyArray<BatchCall> = [];
  const nested = createNestedTracker();
  let reportQueue = Promise.resolve();
  let unwritten = 0;
  let unconfirmedCalls = 0;
  let closing = false;
  let unnoted = 0;
  const thisRun = createRunFailures();
  const counter = createCallCounter(ledger, piVersion, clock);
  const outcomes = createSearchOutcomes(pi, ledger, piVersion, clock);
  let uncompacted: string | undefined;
  let exposure: FeedbackExposure | undefined;
  const footer = createFooter(ledger, dependencies.read ?? readLedger);
  const notify = (ctx: FeedbackCommandContext, text: string, level: "info" | "warning"): void => {
    if (!closing) {
      ctx.ui.notify(text, level);
    }
  };
  const refreshFooter = (): void => {
    void footer.refresh(toggle.enabled());
  };

  const notePersisted = (note: FeedbackNote): void => {
    try {
      pi.appendEntry(FEEDBACK_NOTE_TYPE, note);
    } catch {
      unnoted += 1;
    }
  };

  const toggle = registerFeedbackToggle(pi, {
    tool: FEEDBACK_TOOL,
    active: () => !closing,
    report: async (reason, ctx) => {
      const facts = sessionFacts(ctx.sessionManager);
      const failures = thisRun.snapshot();
      const next = reportQueue.then(async () => recordUser(reason, ctx, facts, failures));
      reportQueue = next.then(
        () => undefined,
        () => undefined,
      );
      await next;
    },
    triage: async (ctx) => {
      const { triage } = dependencies;

      if (triage === undefined) {
        notify(ctx, "Triage isn't available in this Pi.", "warning");

        return;
      }

      notify(
        ctx,
        `Triaging the top ready group with ${modelName(ctx) ?? "the latest openai gpt-*-sol model"}.`,
        "info",
      );
      try {
        const ran = await triage(modelName(ctx));
        notify(ctx, ran.text, ran.code === 0 ? "info" : "warning");
      } finally {
        refreshFooter();
      }
    },
    changed: (recording) => {
      void outcomes.start(recording);
      void footer.refresh(recording);
    },
    expose: (next) => {
      exposure = next;
      pi.registerTool({ ...feedbackTool, exposure: next });
    },
    note: () =>
      ` Ledger: ${ledger}.${unwritten > 0 ? ` ${unwritten} tool errors could not be written to it.` : ""}${unconfirmedCalls > 0 ? ` ${unconfirmedCallBatches(unconfirmedCalls)}.` : ""}${unnoted > 0 ? ` ${unnoted} feedback notes could not be added to the session.` : ""}${uncompacted === undefined ? "" : ` Compacting it failed: ${uncompacted}.`}${outcomes.note()}${footer.note()}`,
  });

  const { compact } = dependencies;

  const runCompact = async (run: () => Promise<void>): Promise<void> => {
    try {
      await run();
      uncompacted = undefined;
    } catch (error) {
      uncompacted = error instanceof Error ? error.message : String(error);
    }
  };

  let compacting = Promise.resolve();

  if (compact !== undefined) {
    pi.on("session_start", () => {
      compacting = runCompact(compact);
    });
  }

  const refreshAreas = (): void => {
    const next = areas.list();

    if (!sameAreas(next, areaList)) {
      areaList = next;
      feedbackTool = { ...feedbackTool, parameters: feedbackParameters(areaList) };
      pi.registerTool(exposure === undefined ? feedbackTool : { ...feedbackTool, exposure });
    }
  };

  pi.on("session_start", async () => {
    refreshAreas();
    await outcomes.start(toggle.enabled());
  });

  pi.on("session_start", (_event, ctx) => {
    if (!closing) {
      footer.attach(ctx);
      void footer.refresh(toggle.enabled(), compacting);
    }
  });

  pi.on("session_compact", refreshFooter);

  pi.on("before_agent_start", () => {
    thisRun.start();
    refreshAreas();
  });

  pi.on("agent_end", async () => {
    unconfirmedCalls = await counter.flush(outcomes.flush);
  });

  pi.on("session_shutdown", async () => {
    closing = true;
    footer.detach();
    await counter.finish(
      async () => {
        await outcomes.flush();
        await compacting;
      },
      (batches) => {
        unconfirmedCalls = batches;
        if (batches > 0) {
          warnUnconfirmed(dependencies.writeWarning ?? writeStderr, batches, ledger);
        }
      },
    );
  });

  const record = async (
    ctx: FeedbackContext,
    params: FeedbackParams,
    facts: SessionFacts,
    failures: ReadonlyArray<RunFailure>,
  ): Promise<FeedbackResult> => {
    const fingerprint = reportFingerprint(params.area, params.component, params.kind);
    const key = reportKey(cleanLedgerText(fingerprint), cleanLedgerText(params.summary));

    try {
      const keys = await savedReportKeys(ledger, cleanLedgerText(facts.session));
      if (keys.has(key)) {
        return result("Already recorded in this session; nothing new was written.", {
          status: "duplicate",
        });
      }

      const named = owners.forReport(params.area, params.actual, params.area === PI_AREA);
      const attribution = await withPathFact(named, owners.piPathsIn(params.actual));
      const toolCallIds = linkedCalls(
        failures,
        {
          session: facts.session,
          area: params.area,
          component: params.component,
          owner: attribution.owner,
        },
        dependencies.ownPackages,
      );
      const event = await appendEvent(
        ledger,
        reportDraft(ctx, piVersion, params, {
          session: facts,
          fingerprint,
          attribution,
          toolCallIds,
        }),
        clock,
      );

      if (event.type !== "report") {
        throw new TypeError("Expected a report from the feedback ledger.");
      }

      const linked = failures.find(
        (failure) =>
          failure.session === event.session &&
          event.toolCallIds?.includes(failure.toolCallId) === true,
      );
      const group = linked?.group ?? groupId(event.owner, event.fingerprint);
      const owner = linked?.owner ?? event.owner;
      refreshFooter();
      notePersisted({ group, owner, summary: event.summary });

      return result(`Recorded in group ${group} (owner ${owner}). Carry on with the task.`, {
        status: "recorded",
        group,
        owner,
      });
    } catch (error) {
      return reportFailure(error);
    }
  };

  const enqueueReport = async (
    ctx: FeedbackContext,
    params: FeedbackParams,
  ): Promise<FeedbackResult> => {
    const facts = sessionFacts(ctx.sessionManager);
    const runFailures = thisRun.current();
    const next = reportQueue.then(async () => record(ctx, params, facts, runFailures));
    reportQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  let feedbackTool: FeedbackTool = {
    name: FEEDBACK_TOOL,
    label: "Harness feedback",
    description:
      "Record friction with the agent harness: a Pi tool, extension, skill or instruction that failed, misled you or was missing. Not for bugs in the user's project.",
    promptSnippet: "Report friction with Pi's tools, extensions, skills or instructions",
    promptGuidelines: [
      "Call harness_feedback when a Pi tool, extension, skill or instruction gets in your way, even if you found a workaround, then carry on with the task.",
      "Do not use harness_feedback for bugs in the user's project or failures of outside services.",
    ],
    parameters: feedbackParameters(areaList),
    outputSchema: FEEDBACK_OUTPUT,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) =>
      toggle.enabled()
        ? enqueueReport(ctx, params)
        : result("Harness feedback is off for this session; nothing was recorded.", {
            status: "off",
          }),
  };
  pi.registerTool(feedbackTool);

  const recordUser = async (
    reason: string,
    ctx: FeedbackCommandContext,
    facts: SessionFacts,
    settle: () => Promise<ReadonlyArray<RunFailure>>,
  ): Promise<void> => {
    const settled = await settle();
    const failures = settled.filter((failure) => failure.session === facts.session);

    try {
      const event = await appendEvent(
        ledger,
        userDraft(ctx, piVersion, reason, {
          session: facts,
          toolCallIds: failures.map((failure) => failure.toolCallId),
        }),
        clock,
      );

      if (event.type !== "user") {
        throw new TypeError("Expected a user report from the feedback ledger.");
      }

      const own = groupId(event.owner, event.fingerprint);
      const groups = groupsOf(failures, event);
      refreshFooter();
      notePersisted({ group: groups[0] ?? own, owner: event.owner, summary: event.reason });
      notify(ctx, userNotice(groups, own, toggle.enabled()), "info");
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      notify(ctx, `Could not record the feedback: ${why}`, "warning");
    }
  };

  pi.registerEntryRenderer(FEEDBACK_NOTE_TYPE, (entry, _options, theme) => {
    const note = Option.getOrUndefined(decodeNote(entry.data));

    return note === undefined ? undefined : renderNote(note, theme);
  });

  pi.on("message_end", (event) => {
    batch = toolCallsOf(event.message) ?? batch;
  });

  const recordFailure = async (
    ctx: FeedbackContext,
    failure: {
      readonly event: ToolExecutionEndEvent;
      readonly error: string;
      readonly structuredContent: unknown;
      readonly session: SessionFacts;
      readonly calls: ReadonlyArray<BatchCall>;
    },
  ): Promise<RunFailure | undefined> => {
    const { event, error, structuredContent, session, calls } = failure;
    const { toolCallId, toolName: tool } = event;
    const failing = calls.find((call) => call.id === toolCallId);
    const ordered = failing !== undefined && isParallelBatch(failing, error, calls, readOnly);
    const named = owners.forSignal(tool, error, structuredContent);
    const knownTool = owners.toolNamed(tool);
    const attribution = await withPathFact(named, owners.piPathsIn(error));
    const draft = signalDraft(ctx, piVersion, attribution, {
      session,
      tool,
      error,
      ordered,
      toolCallId,
    });

    try {
      const saved = await appendEvent(ledger, draft, clock);

      return {
        session: session.session,
        toolCallId,
        tool,
        area: knownTool === undefined ? undefined : areas.toolArea(knownTool),
        owner: attribution.owner,
        group: groupId(attribution.owner, "fingerprint" in saved ? saved.fingerprint : ""),
      };
    } catch {
      unwritten += 1;

      return undefined;
    }
  };

  pi.on("tool_execution_start", (event) => {
    nested.start(event);
  });

  pi.on("tool_execution_end", async (event, ctx) => {
    const { error, structuredContent } = readToolResult(event.result);

    const ended = nested.end(
      { ...event, isError: event.isError && event.toolName !== FEEDBACK_TOOL },
      error,
    );

    if (!toggle.enabled() || event.toolName === FEEDBACK_TOOL) {
      return;
    }

    const session = sessionFacts(ctx.sessionManager);
    const failed = event.isError && !ended.suppressed;
    counter.count({ ...session, ...modelOf(ctx) }, event.toolName, failed);
    outcomes.observe(event, () => ctx.sessionManager.getBranch?.());

    if (failed) {
      await thisRun.track(
        recordFailure(ctx, {
          event,
          error,
          structuredContent,
          session,
          calls: ended.batch ?? batch,
        }),
      );
    }
  });
}
