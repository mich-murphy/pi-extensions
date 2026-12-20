import { Data, Schema } from "effect";

export const MIN_PROTOCOL_VERSION = 22;

export class HerdrConnectionError extends Data.TaggedError("HerdrConnectionError")<{
  readonly endpoint: string;
  readonly reason: string;
}> {
  override get message(): string {
    return `Herdr socket error (${this.endpoint}): ${this.reason}`;
  }
}

export class HerdrTimeoutError extends Data.TaggedError("HerdrTimeoutError")<{
  readonly method: string;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `Herdr request ${this.method} timed out after ${this.timeoutMs}ms`;
  }
}

export class HerdrAbortedError extends Data.TaggedError("HerdrAbortedError")<{
  readonly method: string;
}> {
  override get message(): string {
    return `Herdr request ${this.method} was cancelled`;
  }
}

export class HerdrProtocolError extends Data.TaggedError("HerdrProtocolError")<{
  readonly method: string;
  readonly reason: string;
}> {
  override get message(): string {
    return `Herdr protocol error for ${this.method}: ${this.reason}`;
  }
}

export class HerdrRpcError extends Data.TaggedError("HerdrRpcError")<{
  readonly method: string;
  readonly code: string;
  readonly detail: string;
}> {
  override get message(): string {
    return `Herdr ${this.method} failed [${this.code}]: ${this.detail}`;
  }
}

export type HerdrError =
  | HerdrConnectionError
  | HerdrTimeoutError
  | HerdrAbortedError
  | HerdrProtocolError
  | HerdrRpcError;

export const AgentStatusSchema = Schema.Literals(["idle", "working", "blocked", "done", "unknown"]);

export type AgentStatus = typeof AgentStatusSchema.Type;

export const ReadSourceSchema = Schema.Literals([
  "visible",
  "recent",
  "recent_unwrapped",
  "detection",
]);

export type ReadSource = typeof ReadSourceSchema.Type;

export const ReadFormatSchema = Schema.Literals(["text", "ansi"]);

export type ReadFormat = typeof ReadFormatSchema.Type;

export const SplitDirectionSchema = Schema.Literals(["right", "down"]);

export type SplitDirection = typeof SplitDirectionSchema.Type;

const NullableString = Schema.optionalKey(Schema.NullOr(Schema.String));

const StringRecord = Schema.optionalKey(Schema.Record(Schema.String, Schema.String));

const AgentSessionInfoSchema = Schema.Struct({
  source: Schema.String,
  agent: Schema.String,
  kind: Schema.String,
  value: Schema.String,
});

const WorkspaceWorktreeInfoSchema = Schema.Struct({
  repo_key: Schema.String,
  repo_name: Schema.String,
  repo_root: Schema.String,
  checkout_path: Schema.String,
  is_linked_worktree: Schema.Boolean,
});

const WorkspaceInfoSchema = Schema.Struct({
  workspace_id: Schema.String,
  number: Schema.Number,
  label: Schema.String,
  focused: Schema.Boolean,
  pane_count: Schema.Number,
  tab_count: Schema.Number,
  active_tab_id: Schema.String,
  agent_status: AgentStatusSchema,
  tokens: StringRecord,
  worktree: Schema.optionalKey(Schema.NullOr(WorkspaceWorktreeInfoSchema)),
});

const TabInfoSchema = Schema.Struct({
  tab_id: Schema.String,
  workspace_id: Schema.String,
  number: Schema.Number,
  label: Schema.String,
  focused: Schema.Boolean,
  pane_count: Schema.Number,
  agent_status: AgentStatusSchema,
});

const PaneInfoSchema = Schema.Struct({
  pane_id: Schema.String,
  terminal_id: Schema.String,
  workspace_id: Schema.String,
  tab_id: Schema.String,
  focused: Schema.Boolean,
  agent_status: AgentStatusSchema,
  revision: Schema.Number,
  label: NullableString,
  title: NullableString,
  terminal_title: NullableString,
  terminal_title_stripped: NullableString,
  cwd: NullableString,
  foreground_cwd: NullableString,
  agent: NullableString,
  display_agent: NullableString,
  restore_error: NullableString,
  agent_session: Schema.optionalKey(Schema.NullOr(AgentSessionInfoSchema)),
  state_labels: StringRecord,
  tokens: StringRecord,
});

export type PaneInfo = typeof PaneInfoSchema.Type;

const AgentInfoSchema = Schema.Struct({
  terminal_id: Schema.String,
  agent_status: AgentStatusSchema,
  workspace_id: Schema.String,
  tab_id: Schema.String,
  pane_id: Schema.String,
  focused: Schema.Boolean,
  revision: Schema.Number,
  name: NullableString,
  agent: NullableString,
  display_agent: NullableString,
  title: NullableString,
  terminal_title: NullableString,
  terminal_title_stripped: NullableString,
  cwd: NullableString,
  foreground_cwd: NullableString,
  interactive_ready: Schema.optionalKey(Schema.Boolean),
  launch_pending: Schema.optionalKey(Schema.Boolean),
  completion_seq: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  state_change_seq: Schema.optionalKey(Schema.Number),
  agent_session: Schema.optionalKey(Schema.NullOr(AgentSessionInfoSchema)),
  state_labels: StringRecord,
  tokens: StringRecord,
});

export type AgentInfo = typeof AgentInfoSchema.Type;

const LayoutRectSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

const PaneLayoutSnapshotSchema = Schema.Struct({
  workspace_id: Schema.String,
  tab_id: Schema.String,
  zoomed: Schema.Boolean,
  area: LayoutRectSchema,
  focused_pane_id: Schema.String,
  panes: Schema.Array(
    Schema.Struct({
      pane_id: Schema.String,
      focused: Schema.Boolean,
      rect: LayoutRectSchema,
    }),
  ),
  splits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      direction: SplitDirectionSchema,
      ratio: Schema.Number,
      rect: LayoutRectSchema,
    }),
  ),
});

export type PaneLayoutSnapshot = typeof PaneLayoutSnapshotSchema.Type;

const PaneReadResultSchema = Schema.Struct({
  pane_id: Schema.String,
  workspace_id: Schema.String,
  tab_id: Schema.String,
  source: ReadSourceSchema,
  format: ReadFormatSchema,
  text: Schema.String,
  revision: Schema.Number,
  truncated: Schema.Boolean,
});

export type PaneReadResult = typeof PaneReadResultSchema.Type;

const SessionSnapshotSchema = Schema.Struct({
  version: Schema.String,
  protocol: Schema.Int,
  focused_workspace_id: NullableString,
  focused_tab_id: NullableString,
  focused_pane_id: NullableString,
  workspaces: Schema.Array(WorkspaceInfoSchema),
  tabs: Schema.Array(TabInfoSchema),
  panes: Schema.Array(PaneInfoSchema),
  layouts: Schema.Array(PaneLayoutSnapshotSchema),
  agents: Schema.Array(AgentInfoSchema),
});

export type SessionSnapshot = typeof SessionSnapshotSchema.Type;

export const PongResponseSchema = Schema.Struct({
  type: Schema.Literal("pong"),
  version: Schema.String,
  protocol: Schema.Int,
});

export type PongResponse = typeof PongResponseSchema.Type;

export const SessionSnapshotResponseSchema = Schema.Struct({
  type: Schema.Literal("session_snapshot"),
  snapshot: SessionSnapshotSchema,
});

export const WorkspaceCreatedResponseSchema = Schema.Struct({
  type: Schema.Literal("workspace_created"),
  workspace: WorkspaceInfoSchema,
  tab: TabInfoSchema,
  root_pane: PaneInfoSchema,
});

export type WorkspaceCreatedResponse = typeof WorkspaceCreatedResponseSchema.Type;

export const TabCreatedResponseSchema = Schema.Struct({
  type: Schema.Literal("tab_created"),
  tab: TabInfoSchema,
  root_pane: PaneInfoSchema,
});

export type TabCreatedResponse = typeof TabCreatedResponseSchema.Type;

export const PaneInfoResponseSchema = Schema.Struct({
  type: Schema.Literal("pane_info"),
  pane: PaneInfoSchema,
});

export const PaneListResponseSchema = Schema.Struct({
  type: Schema.Literal("pane_list"),
  panes: Schema.Array(PaneInfoSchema),
});

export const PaneLayoutResponseSchema = Schema.Struct({
  type: Schema.Literal("pane_layout"),
  layout: PaneLayoutSnapshotSchema,
});

export const PaneReadResponseSchema = Schema.Struct({
  type: Schema.Literal("pane_read"),
  read: PaneReadResultSchema,
});

export const OutputMatchedResponseSchema = Schema.Struct({
  type: Schema.Literal("output_matched"),
  pane_id: Schema.String,
  revision: Schema.Number,
  matched_line: NullableString,
  read: PaneReadResultSchema,
});

export type OutputMatchedResponse = typeof OutputMatchedResponseSchema.Type;

export const AgentListResponseSchema = Schema.Struct({
  type: Schema.Literal("agent_list"),
  agents: Schema.Array(AgentInfoSchema),
});

export const AgentInfoResponseSchema = Schema.Struct({
  type: Schema.Literal("agent_info"),
  agent: AgentInfoSchema,
});

export const AgentStartedResponseSchema = Schema.Struct({
  type: Schema.Literal("agent_started"),
  agent: AgentInfoSchema,
  argv: Schema.Array(Schema.String),
});

export type AgentStartedResponse = typeof AgentStartedResponseSchema.Type;

export const AgentPromptedResponseSchema = Schema.Struct({
  type: Schema.Literal("agent_prompted"),
  agent: AgentInfoSchema,
});

export const OkResponseSchema = Schema.Struct({
  type: Schema.Literal("ok"),
});

export type OkResponse = typeof OkResponseSchema.Type;

const WireSuccessSchema = Schema.Struct({
  id: Schema.String,
  result: Schema.Unknown,
  error: Schema.optionalKey(Schema.Never),
});

const WireErrorSchema = Schema.Struct({
  id: Schema.String,
  error: Schema.Struct({
    code: Schema.String,
    message: Schema.String,
  }),
  result: Schema.optionalKey(Schema.Never),
});

export const WireEnvelopeSchema = Schema.Union([WireSuccessSchema, WireErrorSchema]);
