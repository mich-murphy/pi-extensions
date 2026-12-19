import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  AgentStatusSchema,
  ReadFormatSchema,
  ReadSourceSchema,
  SplitDirectionSchema,
} from "./protocol.ts";

const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);
const StringMap = Type.Record(Type.String(), Type.String());
const UINT32_MAX = 4_294_967_295;

const AGENT_STATUS_ENUM = StringEnum(AgentStatusSchema.literals);
const READ_SOURCE_ENUM = StringEnum(ReadSourceSchema.literals);
const READ_FORMAT_ENUM = StringEnum(ReadFormatSchema.literals);
const SPLIT_DIRECTION_ENUM = StringEnum(SplitDirectionSchema.literals);

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const MUTATING_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const IDEMPOTENT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const DESTRUCTIVE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export const EXECUTION_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const AgentSessionOutput = Type.Object({
  source: Type.String(),
  agent: Type.String(),
  kind: Type.String(),
  value: Type.String(),
});

const WorktreeOutput = Type.Object({
  repo_key: Type.String(),
  repo_name: Type.String(),
  repo_root: Type.String(),
  checkout_path: Type.String(),
  is_linked_worktree: Type.Boolean(),
});

const WORKSPACE_OUTPUT = Type.Object(
  {
    workspace_id: Type.String(),
    number: Type.Number(),
    label: Type.String(),
    focused: Type.Boolean(),
    pane_count: Type.Number(),
    tab_count: Type.Number(),
    active_tab_id: Type.String(),
    agent_status: AGENT_STATUS_ENUM,
    tokens: Type.Optional(StringMap),
    worktree: Type.Optional(Type.Union([WorktreeOutput, Type.Null()])),
  },
  { title: "WorkspaceInfo" },
);

const TAB_OUTPUT = Type.Object(
  {
    tab_id: Type.String(),
    workspace_id: Type.String(),
    number: Type.Number(),
    label: Type.String(),
    focused: Type.Boolean(),
    pane_count: Type.Number(),
    agent_status: AGENT_STATUS_ENUM,
  },
  { title: "TabInfo" },
);

const PANE_INFO_OUTPUT = Type.Object(
  {
    pane_id: Type.String(),
    terminal_id: Type.String(),
    workspace_id: Type.String(),
    tab_id: Type.String(),
    focused: Type.Boolean(),
    agent_status: AGENT_STATUS_ENUM,
    revision: Type.Number(),
    label: Type.Optional(NullableString),
    title: Type.Optional(NullableString),
    terminal_title: Type.Optional(NullableString),
    terminal_title_stripped: Type.Optional(NullableString),
    cwd: Type.Optional(NullableString),
    foreground_cwd: Type.Optional(NullableString),
    agent: Type.Optional(NullableString),
    display_agent: Type.Optional(NullableString),
    restore_error: Type.Optional(NullableString),
    agent_session: Type.Optional(Type.Union([AgentSessionOutput, Type.Null()])),
    state_labels: Type.Optional(StringMap),
    tokens: Type.Optional(StringMap),
  },
  { title: "PaneInfo" },
);

const AGENT_INFO_OUTPUT = Type.Object(
  {
    terminal_id: Type.String(),
    agent_status: AGENT_STATUS_ENUM,
    workspace_id: Type.String(),
    tab_id: Type.String(),
    pane_id: Type.String(),
    focused: Type.Boolean(),
    revision: Type.Number(),
    name: Type.Optional(NullableString),
    agent: Type.Optional(NullableString),
    display_agent: Type.Optional(NullableString),
    title: Type.Optional(NullableString),
    terminal_title: Type.Optional(NullableString),
    terminal_title_stripped: Type.Optional(NullableString),
    cwd: Type.Optional(NullableString),
    foreground_cwd: Type.Optional(NullableString),
    interactive_ready: Type.Optional(Type.Boolean()),
    launch_pending: Type.Optional(Type.Boolean()),
    completion_seq: Type.Optional(NullableNumber),
    state_change_seq: Type.Optional(Type.Number()),
    agent_session: Type.Optional(Type.Union([AgentSessionOutput, Type.Null()])),
    state_labels: Type.Optional(StringMap),
    tokens: Type.Optional(StringMap),
  },
  { title: "AgentInfo" },
);

const LayoutRectOutput = Type.Object(
  {
    x: Type.Number(),
    y: Type.Number(),
    width: Type.Number(),
    height: Type.Number(),
  },
  { title: "LayoutRect" },
);

const PANE_LAYOUT_INFO_OUTPUT = Type.Object(
  {
    workspace_id: Type.String(),
    tab_id: Type.String(),
    zoomed: Type.Boolean(),
    area: LayoutRectOutput,
    focused_pane_id: Type.String(),
    panes: Type.Array(
      Type.Object({
        pane_id: Type.String(),
        focused: Type.Boolean(),
        rect: LayoutRectOutput,
      }),
    ),
    splits: Type.Array(
      Type.Object({
        id: Type.String(),
        direction: SPLIT_DIRECTION_ENUM,
        ratio: Type.Number(),
        rect: LayoutRectOutput,
      }),
    ),
  },
  { title: "PaneLayout" },
);

const PANE_READ_INFO_OUTPUT = Type.Object(
  {
    pane_id: Type.String(),
    workspace_id: Type.String(),
    tab_id: Type.String(),
    source: READ_SOURCE_ENUM,
    format: READ_FORMAT_ENUM,
    text: Type.String(),
    revision: Type.Number(),
    truncated: Type.Boolean(),
  },
  { title: "PaneReadResult" },
);

export const PANE_OUTPUT = Type.Object({ pane: PANE_INFO_OUTPUT });

export const AGENT_OUTPUT = Type.Object({ agent: AGENT_INFO_OUTPUT });

export const PANE_LAYOUT_OUTPUT = Type.Object({ layout: PANE_LAYOUT_INFO_OUTPUT });

export const PANE_READ_OUTPUT = Type.Object({ read: PANE_READ_INFO_OUTPUT });

export const SNAPSHOT_OUTPUT = Type.Object({
  caller: Type.Object({
    workspace_id: NullableString,
    tab_id: NullableString,
    pane_id: NullableString,
  }),
  version: Type.String(),
  protocol: Type.Number(),
  focused_workspace_id: Type.Optional(NullableString),
  focused_tab_id: Type.Optional(NullableString),
  focused_pane_id: Type.Optional(NullableString),
  workspaces: Type.Array(WORKSPACE_OUTPUT),
  tabs: Type.Array(TAB_OUTPUT),
  panes: Type.Array(PANE_INFO_OUTPUT),
  layouts: Type.Array(PANE_LAYOUT_INFO_OUTPUT),
  agents: Type.Array(AGENT_INFO_OUTPUT),
});

export const WORKSPACE_CREATED_OUTPUT = Type.Object({
  workspace: WORKSPACE_OUTPUT,
  tab: TAB_OUTPUT,
  root_pane: PANE_INFO_OUTPUT,
});

export const TAB_CREATED_OUTPUT = Type.Object({
  tab: TAB_OUTPUT,
  root_pane: PANE_INFO_OUTPUT,
});

export const PANE_LIST_OUTPUT = Type.Object({
  panes: Type.Array(PANE_INFO_OUTPUT),
});

export const AGENT_LIST_OUTPUT = Type.Object({
  agents: Type.Array(AGENT_INFO_OUTPUT),
});

export const AGENT_STARTED_OUTPUT = Type.Object({
  agent: AGENT_INFO_OUTPUT,
  argv: Type.Array(Type.String()),
});

export const WAIT_OUTPUT_RESULT = Type.Object({
  pane_id: Type.String(),
  revision: Type.Number(),
  matched_line: Type.Optional(NullableString),
  read: PANE_READ_INFO_OUTPUT,
});

export const OK_OUTPUT = Type.Object({
  ok: Type.Boolean(),
});

export const AGENT_FOCUS_OUTPUT = Type.Object({
  ok: Type.Boolean(),
  agent: Type.Optional(AGENT_INFO_OUTPUT),
});

export const EMPTY_PARAMS = Type.Object({});

export const WORKSPACE_CREATE_PARAMS = Type.Object({
  cwd: Type.Optional(Type.String()),
  label: Type.Optional(Type.String()),
  focus: Type.Optional(Type.Boolean({ description: "Default false" })),
});

export const WORKSPACE_CLOSE_PARAMS = Type.Object({
  workspace_id: Type.String(),
  close_group: Type.Optional(Type.Boolean({ description: "Close linked worktrees too" })),
});

export const TAB_CREATE_PARAMS = Type.Object({
  workspace_id: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  label: Type.Optional(Type.String()),
  focus: Type.Optional(Type.Boolean({ description: "Default false" })),
});

export const TAB_CLOSE_PARAMS = Type.Object({
  tab_id: Type.String(),
});

export const PANE_LIST_PARAMS = Type.Object({
  workspace_id: Type.Optional(Type.String()),
});

export const PANE_LAYOUT_PARAMS = Type.Object({
  pane_id: Type.Optional(Type.String({ description: "Defaults to caller pane" })),
});

export const PANE_SPLIT_PARAMS = Type.Object({
  direction: SPLIT_DIRECTION_ENUM,
  pane_id: Type.Optional(Type.String({ description: "Defaults to caller pane" })),
  workspace_id: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  focus: Type.Optional(Type.Boolean({ description: "Default false" })),
  ratio: Type.Optional(Type.Number({ exclusiveMinimum: 0, exclusiveMaximum: 1 })),
});

export const PANE_RUN_PARAMS = Type.Object({
  pane_id: Type.String(),
  command: Type.String(),
});

export const PANE_SEND_TEXT_PARAMS = Type.Object({
  pane_id: Type.String(),
  text: Type.String(),
});

export const PANE_SEND_KEYS_PARAMS = Type.Object({
  pane_id: Type.String(),
  keys: Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    description: "e.g. ['ctrl+c', 'enter']",
  }),
});

export const PANE_READ_PARAMS = Type.Object({
  pane_id: Type.String(),
  source: Type.Optional(READ_SOURCE_ENUM),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: UINT32_MAX })),
  format: Type.Optional(READ_FORMAT_ENUM),
  strip_ansi: Type.Optional(Type.Boolean()),
});

export const PANE_WAIT_OUTPUT_PARAMS = Type.Object({
  pane_id: Type.String(),
  match: Type.Optional(Type.String({ minLength: 1, description: "Substring" })),
  regex: Type.Optional(Type.String({ minLength: 1, description: "Rust regex" })),
  source: Type.Optional(READ_SOURCE_ENUM),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: UINT32_MAX })),
  strip_ansi: Type.Optional(Type.Boolean()),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const PANE_ID_PARAMS = Type.Object({
  pane_id: Type.String(),
});

export const PANE_RENAME_PARAMS = Type.Object({
  pane_id: Type.String(),
  label: Type.Optional(Type.String()),
});

export const AGENT_TARGET_PARAMS = Type.Object({
  target: Type.String({ description: "Agent name or pane_id" }),
});

export const AGENT_START_PARAMS = Type.Object({
  name: Type.String(),
  kind: Type.String({ description: "e.g. pi, claude, codex" }),
  pane_id: Type.String(),
  args: Type.Optional(Type.Array(Type.String())),
  timeout_ms: Type.Optional(Type.Integer({ exclusiveMinimum: 3000, maximum: 300_000 })),
});

export const AGENT_PROMPT_PARAMS = Type.Object({
  target: Type.String(),
  text: Type.String(),
  wait: Type.Optional(Type.Boolean({ description: "Wait for settled state" })),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 0 })),
  until: Type.Optional(Type.Array(AGENT_STATUS_ENUM, { minItems: 1 })),
});

export const AGENT_WAIT_PARAMS = Type.Object({
  target: Type.String(),
  until: Type.Optional(Type.Array(AGENT_STATUS_ENUM, { minItems: 1 })),
  timeout_ms: Type.Optional(Type.Integer({ minimum: 0 })),
});

export const AGENT_READ_PARAMS = Type.Object({
  target: Type.String(),
  source: Type.Optional(READ_SOURCE_ENUM),
  lines: Type.Optional(Type.Integer({ minimum: 1, maximum: UINT32_MAX })),
  format: Type.Optional(READ_FORMAT_ENUM),
  strip_ansi: Type.Optional(Type.Boolean()),
});

export const AGENT_SEND_KEYS_PARAMS = Type.Object({
  target: Type.String(),
  keys: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
});
