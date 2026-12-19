import type { JsonValue } from "@earendil-works/pi-ai";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateTail,
} from "@earendil-works/pi-coding-agent";
import type { ToolAnnotations, ToolExposure, ToolNamespace } from "@earendil-works/pi-coding-agent";
import { Cause, Effect, Predicate } from "effect";
import type { Static, TSchema } from "typebox";
import { createHerdrClient } from "./client.ts";
import type { CallerContext, HerdrClient, HerdrEnvironment, HerdrTransport } from "./client.ts";
import type { AgentStatus, HerdrError, PaneReadResult, SessionSnapshot } from "./protocol.ts";
import {
  AGENT_FOCUS_OUTPUT,
  AGENT_LIST_OUTPUT,
  AGENT_OUTPUT,
  AGENT_PROMPT_PARAMS,
  AGENT_READ_PARAMS,
  AGENT_SEND_KEYS_PARAMS,
  AGENT_START_PARAMS,
  AGENT_STARTED_OUTPUT,
  AGENT_TARGET_PARAMS,
  AGENT_WAIT_PARAMS,
  DESTRUCTIVE_ANNOTATIONS,
  EMPTY_PARAMS,
  EXECUTION_ANNOTATIONS,
  IDEMPOTENT_ANNOTATIONS,
  MUTATING_ANNOTATIONS,
  OK_OUTPUT,
  PANE_ID_PARAMS,
  PANE_LAYOUT_OUTPUT,
  PANE_LAYOUT_PARAMS,
  PANE_LIST_OUTPUT,
  PANE_LIST_PARAMS,
  PANE_OUTPUT,
  PANE_READ_OUTPUT,
  PANE_READ_PARAMS,
  PANE_RENAME_PARAMS,
  PANE_RUN_PARAMS,
  PANE_SEND_KEYS_PARAMS,
  PANE_SEND_TEXT_PARAMS,
  PANE_SPLIT_PARAMS,
  PANE_WAIT_OUTPUT_PARAMS,
  READ_ONLY_ANNOTATIONS,
  SNAPSHOT_OUTPUT,
  TAB_CLOSE_PARAMS,
  TAB_CREATE_PARAMS,
  TAB_CREATED_OUTPUT,
  WAIT_OUTPUT_RESULT,
  WORKSPACE_CLOSE_PARAMS,
  WORKSPACE_CREATE_PARAMS,
  WORKSPACE_CREATED_OUTPUT,
} from "./schemas.ts";

const CODEMODE_TOOL = "codemode";
const TOOL_PREFIX = "herdr__";
const CODEMODE_MAX_READ_BYTES = 512 * 1024;
const CLOSE_GUIDELINE =
  "Only close Herdr panes, tabs, or workspaces you created unless explicitly asked.";

const HERDR_NAMESPACE: ToolNamespace = {
  name: "herdr",
  description: "Control Herdr workspaces, tabs, panes, and coding agents.",
  instructions:
    "Prefer sibling panes via tools.herdr.pane_split (defaults: caller pane, cwd, focus=false). Inspect tools.herdr.pane_layout first: split wide panes right, tall panes down. Use pane_* for shells and agent_* for coding agents. Only close panes, tabs, or workspaces you created unless asked.",
};

export type ToolExecutionContext = {
  readonly cwd: string;
};

export type HerdrToolResult<Structured extends JsonValue = JsonValue> = {
  readonly content: Array<{ readonly type: "text"; readonly text: string }>;
  readonly details: undefined;
  readonly structuredContent: Structured;
};

export type HerdrToolDefinition<
  Parameters extends TSchema = TSchema,
  Structured extends JsonValue = JsonValue,
> = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: Parameters;
  readonly outputSchema: TSchema;
  readonly exposure: ToolExposure;
  readonly namespace: ToolNamespace;
  readonly annotations: ToolAnnotations;
  readonly promptGuidelines?: Array<string>;
  readonly execute: (
    toolCallId: string,
    params: Static<Parameters>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ToolExecutionContext,
  ) => Promise<HerdrToolResult<Structured>>;
};

type DeepReadonly<T> = T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;

export type SessionHandler = () => void;

export type HerdrRegistration = {
  readonly registerTool: <Parameters extends TSchema, Structured extends JsonValue = JsonValue>(
    tool: HerdrToolDefinition<Parameters, Structured>,
  ) => void;
  readonly on: ((name: "session_start", handler: SessionHandler) => void) &
    ((name: "session_shutdown", handler: SessionHandler) => void);
  readonly getActiveTools: () => Array<string>;
  readonly getAllTools: () => Array<{
    readonly name: string;
    readonly exposure?: ToolExposure;
  }>;
  readonly setActiveTools: (names: Array<string>) => void;
  readonly getSettings?: () => { readonly codemode?: { readonly mode?: string } };
};

export type HerdrDependencies = {
  readonly environment: HerdrEnvironment;
  readonly createTransport: (endpoint: string) => HerdrTransport;
};

function formatUnknownError(value: unknown): string {
  try {
    return String(value);
  } catch {
    return "Unknown Herdr error";
  }
}

async function runEffect<T>(effect: Effect.Effect<T, HerdrError>): Promise<T> {
  const exit = await Effect.runPromiseExit(effect);

  if (exit._tag === "Success") {
    return exit.value;
  }

  const squashed = Cause.squash(exit.cause);

  if (Predicate.isError(squashed)) {
    throw squashed;
  }

  throw new Error(formatUnknownError(squashed));
}

function structuredResult<T extends JsonValue>(text: string, data: T): HerdrToolResult<T> {
  return {
    content: [{ type: "text", text }],
    details: undefined,
    structuredContent: data,
  };
}

function formatTruncatedText(text: string): string {
  const truncated = truncateTail(text, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });

  if (!truncated.truncated) {
    return truncated.content;
  }

  return `${truncated.content}\n\n[Output truncated to last ${truncated.outputLines} of ${truncated.totalLines} lines]`;
}

function formatReadText(read: PaneReadResult): string {
  return formatTruncatedText(read.text);
}

function capStructuredRead(read: PaneReadResult): PaneReadResult {
  if (Buffer.byteLength(read.text, "utf8") <= CODEMODE_MAX_READ_BYTES) {
    return read;
  }

  const truncated = truncateTail(read.text, {
    maxLines: Number.MAX_SAFE_INTEGER,
    maxBytes: CODEMODE_MAX_READ_BYTES,
  });

  return {
    ...read,
    text: truncated.content,
    truncated: true,
  };
}

function formatWaitSummary(
  paneId: string,
  matchedLine: string | null | undefined,
  read: PaneReadResult,
): string {
  if (matchedLine !== undefined && matchedLine !== null && matchedLine.length > 0) {
    return formatTruncatedText(matchedLine);
  }

  const fallbackText = formatReadText(read);

  return fallbackText.length > 0 ? fallbackText : `Matched output in ${paneId}`;
}

function reconcileCaller(caller: CallerContext, snapshot: SessionSnapshot): CallerContext {
  if (caller.pane_id !== null && !snapshot.panes.some((pane) => pane.pane_id === caller.pane_id)) {
    return { workspace_id: null, tab_id: null, pane_id: null };
  }

  const tabValid =
    caller.tab_id === null || snapshot.tabs.some((tab) => tab.tab_id === caller.tab_id);
  const workspaceValid =
    caller.workspace_id === null ||
    snapshot.workspaces.some((workspace) => workspace.workspace_id === caller.workspace_id);

  return {
    workspace_id: workspaceValid ? caller.workspace_id : null,
    tab_id: tabValid ? caller.tab_id : null,
    pane_id: caller.pane_id,
  };
}

function combineSignal(
  callSignal: AbortSignal | undefined,
  shutdownSignal: AbortSignal,
): AbortSignal {
  return callSignal === undefined ? shutdownSignal : AbortSignal.any([callSignal, shutdownSignal]);
}

function registerTools(
  pi: HerdrRegistration,
  client: HerdrClient,
  caller: CallerContext,
  getShutdownSignal: () => AbortSignal,
): void {
  const signalFor = (callSignal: AbortSignal | undefined): AbortSignal =>
    combineSignal(callSignal, getShutdownSignal());

  const register = <Parameters extends TSchema, Output extends TSchema>(
    definition: Omit<
      HerdrToolDefinition<Parameters, DeepReadonly<Static<Output>>>,
      "exposure" | "namespace" | "outputSchema"
    > & { readonly outputSchema: Output },
  ): void => {
    pi.registerTool({
      ...definition,
      exposure: "codemode",
      namespace: HERDR_NAMESPACE,
    });
  };

  register({
    name: `${TOOL_PREFIX}snapshot`,
    label: "Herdr snapshot",
    description: "Caller IDs and live workspaces, tabs, panes, layouts, and agents.",
    parameters: EMPTY_PARAMS,
    outputSchema: SNAPSHOT_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, _params, signal) => {
      const snapshot = await runEffect(client.snapshot({ signal: signalFor(signal) }));
      const data = { caller: reconcileCaller(caller, snapshot), ...snapshot };

      return structuredResult(
        `${snapshot.workspaces.length} workspaces, ${snapshot.panes.length} panes, ${snapshot.agents.length} agents`,
        data,
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}workspace_create`,
    label: "Create Herdr workspace",
    description: "Create a workspace with initial tab and root pane.",
    parameters: WORKSPACE_CREATE_PARAMS,
    outputSchema: WORKSPACE_CREATED_OUTPUT,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const created = await runEffect(
        client.workspace.create(
          {
            cwd: params.cwd ?? ctx.cwd,
            label: params.label ?? null,
            focus: params.focus ?? false,
          },
          { signal: signalFor(signal) },
        ),
      );
      const data = {
        workspace: created.workspace,
        tab: created.tab,
        root_pane: created.root_pane,
      };

      return structuredResult(
        `Created workspace ${created.workspace.workspace_id} (pane ${created.root_pane.pane_id})`,
        data,
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}workspace_close`,
    label: "Close Herdr workspace",
    description: "Close a workspace and its panes.",
    parameters: WORKSPACE_CLOSE_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    promptGuidelines: [CLOSE_GUIDELINE],
    execute: async (_id, params, signal) => {
      await runEffect(
        client.workspace.close(
          {
            workspace_id: params.workspace_id,
            close_group: params.close_group ?? false,
          },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Closed workspace ${params.workspace_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}tab_create`,
    label: "Create Herdr tab",
    description: "Create a tab with root pane in a workspace.",
    parameters: TAB_CREATE_PARAMS,
    outputSchema: TAB_CREATED_OUTPUT,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const created = await runEffect(
        client.tab.create(
          {
            workspace_id: params.workspace_id ?? caller.workspace_id,
            cwd: params.cwd ?? ctx.cwd,
            label: params.label ?? null,
            focus: params.focus ?? false,
          },
          { signal: signalFor(signal) },
        ),
      );
      const data = { tab: created.tab, root_pane: created.root_pane };

      return structuredResult(
        `Created tab ${created.tab.tab_id} (pane ${created.root_pane.pane_id})`,
        data,
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}tab_close`,
    label: "Close Herdr tab",
    description: "Close a tab and its panes.",
    parameters: TAB_CLOSE_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    promptGuidelines: [CLOSE_GUIDELINE],
    execute: async (_id, params, signal) => {
      await runEffect(client.tab.close({ tab_id: params.tab_id }, { signal: signalFor(signal) }));

      return structuredResult(`Closed tab ${params.tab_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_list`,
    label: "List Herdr panes",
    description: "List panes, optionally filtered by workspace.",
    parameters: PANE_LIST_PARAMS,
    outputSchema: PANE_LIST_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const panes = await runEffect(
        client.pane.list(
          { workspace_id: params.workspace_id ?? null },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`${panes.length} pane(s)`, { panes });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_layout`,
    label: "Herdr pane layout",
    description: "Inspect tab pane rectangles and splits.",
    parameters: PANE_LAYOUT_PARAMS,
    outputSchema: PANE_LAYOUT_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const layout = await runEffect(
        client.pane.layout(
          { pane_id: params.pane_id ?? caller.pane_id },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(
        `Tab ${layout.tab_id}: ${layout.panes.length} pane(s) in ${layout.area.width}x${layout.area.height}`,
        { layout },
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_split`,
    label: "Split Herdr pane",
    description: "Split a pane right or down (defaults: caller pane, cwd, focus=false).",
    parameters: PANE_SPLIT_PARAMS,
    outputSchema: PANE_OUTPUT,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (_id, params, signal, _onUpdate, ctx) => {
      const targetPaneId =
        params.pane_id ??
        (params.workspace_id !== undefined && params.workspace_id !== caller.workspace_id
          ? null
          : caller.pane_id);
      const pane = await runEffect(
        client.pane.split(
          {
            direction: params.direction,
            target_pane_id: targetPaneId,
            workspace_id: params.workspace_id ?? null,
            cwd: params.cwd ?? ctx.cwd,
            focus: params.focus ?? false,
            ratio: params.ratio ?? null,
          },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Split pane -> ${pane.pane_id}`, { pane });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_run`,
    label: "Run command in Herdr pane",
    description: "Send a shell command plus Enter.",
    parameters: PANE_RUN_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      await runEffect(
        client.pane.run(
          { pane_id: params.pane_id, command: params.command },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Queued command in ${params.pane_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_send_text`,
    label: "Send text to Herdr pane",
    description: "Write literal text without Enter.",
    parameters: PANE_SEND_TEXT_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      await runEffect(
        client.pane.sendText(
          { pane_id: params.pane_id, text: params.text },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Sent text to ${params.pane_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_send_keys`,
    label: "Send keys to Herdr pane",
    description: "Send logical keys to a pane.",
    parameters: PANE_SEND_KEYS_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      await runEffect(
        client.pane.sendKeys(
          { pane_id: params.pane_id, keys: params.keys },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Sent keys to ${params.pane_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_read`,
    label: "Read Herdr pane",
    description: "Read pane output (default: recent_unwrapped text).",
    parameters: PANE_READ_PARAMS,
    outputSchema: PANE_READ_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const format = params.format ?? "text";
      const read = await runEffect(
        client.pane.read(
          {
            pane_id: params.pane_id,
            source: params.source ?? "recent_unwrapped",
            lines: params.lines ?? null,
            format,
            strip_ansi: params.strip_ansi ?? format === "text",
          },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(formatReadText(read), { read: capStructuredRead(read) });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_wait_output`,
    label: "Wait for Herdr pane output",
    description: "Wait for pane output matching substring or Rust regex.",
    parameters: PANE_WAIT_OUTPUT_PARAMS,
    outputSchema: WAIT_OUTPUT_RESULT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const hasMatch = params.match !== undefined;
      const hasRegex = params.regex !== undefined;

      if (hasMatch === hasRegex) {
        throw new Error("Provide exactly one of match or regex");
      }

      const matcher =
        params.match === undefined
          ? ({ type: "regex", value: params.regex ?? "" } as const)
          : ({ type: "substring", value: params.match } as const);

      const matched = await runEffect(
        client.pane.waitOutput(
          {
            pane_id: params.pane_id,
            source: params.source ?? "recent_unwrapped",
            match: matcher,
            lines: params.lines ?? null,
            strip_ansi: params.strip_ansi ?? true,
            timeout_ms: params.timeout_ms ?? null,
          },
          { signal: signalFor(signal) },
        ),
      );
      const data = {
        pane_id: matched.pane_id,
        revision: matched.revision,
        matched_line: matched.matched_line ?? null,
        read: capStructuredRead(matched.read),
      };

      return structuredResult(
        formatWaitSummary(matched.pane_id, matched.matched_line, matched.read),
        data,
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_focus`,
    label: "Focus Herdr pane",
    description: "Focus a pane.",
    parameters: PANE_ID_PARAMS,
    outputSchema: PANE_OUTPUT,
    annotations: IDEMPOTENT_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const pane = await runEffect(
        client.pane.focus({ pane_id: params.pane_id }, { signal: signalFor(signal) }),
      );

      return structuredResult(`Focused pane ${pane.pane_id}`, { pane });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_rename`,
    label: "Rename Herdr pane",
    description: "Set or clear a pane label.",
    parameters: PANE_RENAME_PARAMS,
    outputSchema: PANE_OUTPUT,
    annotations: IDEMPOTENT_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const pane = await runEffect(
        client.pane.rename(
          { pane_id: params.pane_id, label: params.label ?? null },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Renamed pane ${pane.pane_id}`, { pane });
    },
  });
  register({
    name: `${TOOL_PREFIX}pane_close`,
    label: "Close Herdr pane",
    description: "Close a pane.",
    parameters: PANE_ID_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: DESTRUCTIVE_ANNOTATIONS,
    promptGuidelines: [CLOSE_GUIDELINE],
    execute: async (_id, params, signal) => {
      await runEffect(
        client.pane.close({ pane_id: params.pane_id }, { signal: signalFor(signal) }),
      );

      return structuredResult(`Closed pane ${params.pane_id}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_list`,
    label: "List Herdr agents",
    description: "List coding agents across panes.",
    parameters: EMPTY_PARAMS,
    outputSchema: AGENT_LIST_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, _params, signal) => {
      const agents = await runEffect(client.agent.list({ signal: signalFor(signal) }));

      return structuredResult(`${agents.length} agent(s)`, { agents });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_get`,
    label: "Get Herdr agent",
    description: "Get agent details by name or pane ID.",
    parameters: AGENT_TARGET_PARAMS,
    outputSchema: AGENT_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const agent = await runEffect(
        client.agent.get({ target: params.target }, { signal: signalFor(signal) }),
      );

      return structuredResult(
        `${agent.name ?? agent.pane_id} (${agent.agent ?? "unknown"}): ${agent.agent_status}`,
        { agent },
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_start`,
    label: "Start Herdr agent",
    description: "Start a coding agent in an idle shell pane.",
    parameters: AGENT_START_PARAMS,
    outputSchema: AGENT_STARTED_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const started = await runEffect(
        client.agent.start(
          {
            name: params.name,
            kind: params.kind,
            pane_id: params.pane_id,
            args: params.args ?? [],
            timeout_ms: params.timeout_ms ?? null,
          },
          { signal: signalFor(signal) },
        ),
      );
      const data = { agent: started.agent, argv: started.argv };

      return structuredResult(
        `Started ${params.kind} agent ${params.name} in ${started.agent.pane_id}`,
        data,
      );
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_prompt`,
    label: "Prompt Herdr agent",
    description: "Prompt an agent; optionally wait for settled state.",
    parameters: AGENT_PROMPT_PARAMS,
    outputSchema: AGENT_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const shouldWait =
        params.wait !== false &&
        (params.wait === true || params.until !== undefined || params.timeout_ms !== undefined);
      let wait: {
        readonly timeout_ms: number | null;
        readonly until?: ReadonlyArray<AgentStatus>;
      } | null = null;

      if (shouldWait) {
        wait =
          params.until === undefined
            ? { timeout_ms: params.timeout_ms ?? null }
            : { timeout_ms: params.timeout_ms ?? null, until: params.until };
      }

      const agent = await runEffect(
        client.agent.prompt(
          { target: params.target, text: params.text, wait },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Prompted ${agent.name ?? agent.pane_id}: ${agent.agent_status}`, {
        agent,
      });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_wait`,
    label: "Wait for Herdr agent",
    description: "Wait for an agent to reach idle/done/blocked or explicit states.",
    parameters: AGENT_WAIT_PARAMS,
    outputSchema: AGENT_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const request =
        params.until === undefined
          ? { target: params.target, timeout_ms: params.timeout_ms ?? null }
          : {
              target: params.target,
              timeout_ms: params.timeout_ms ?? null,
              until: params.until,
            };
      const agent = await runEffect(client.agent.wait(request, { signal: signalFor(signal) }));

      return structuredResult(`${agent.name ?? agent.pane_id} is ${agent.agent_status}`, { agent });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_read`,
    label: "Read Herdr agent",
    description: "Read terminal output from an agent pane.",
    parameters: AGENT_READ_PARAMS,
    outputSchema: PANE_READ_OUTPUT,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const format = params.format ?? "text";
      const read = await runEffect(
        client.agent.read(
          {
            target: params.target,
            source: params.source ?? "recent_unwrapped",
            lines: params.lines ?? null,
            format,
            strip_ansi: params.strip_ansi ?? format === "text",
          },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(formatReadText(read), { read: capStructuredRead(read) });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_send_keys`,
    label: "Send keys to Herdr agent",
    description: "Send logical keys to an agent.",
    parameters: AGENT_SEND_KEYS_PARAMS,
    outputSchema: OK_OUTPUT,
    annotations: EXECUTION_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      await runEffect(
        client.agent.sendKeys(
          { target: params.target, keys: params.keys },
          { signal: signalFor(signal) },
        ),
      );

      return structuredResult(`Sent keys to agent ${params.target}`, { ok: true });
    },
  });
  register({
    name: `${TOOL_PREFIX}agent_focus`,
    label: "Focus Herdr agent",
    description: "Focus an agent's pane.",
    parameters: AGENT_TARGET_PARAMS,
    outputSchema: AGENT_FOCUS_OUTPUT,
    annotations: IDEMPOTENT_ANNOTATIONS,
    execute: async (_id, params, signal) => {
      const focused = await runEffect(
        client.agent.focus({ target: params.target }, { signal: signalFor(signal) }),
      );

      if ("pane_id" in focused) {
        return structuredResult(`Focused agent ${focused.name ?? focused.pane_id}`, {
          ok: true,
          agent: focused,
        });
      }

      return structuredResult(`Focused agent ${params.target}`, { ok: true });
    },
  });
}

function hasRegisteredHerdrTools(pi: HerdrRegistration): boolean {
  return pi.getAllTools().some((entry) => entry.name.startsWith(TOOL_PREFIX));
}

function isCodemodeOnlyMode(pi: HerdrRegistration): boolean {
  return pi.getSettings?.().codemode?.mode === "only";
}

function shouldActivateCodemode(pi: HerdrRegistration, active: ReadonlyArray<string>): boolean {
  if (active.includes(CODEMODE_TOOL) || isCodemodeOnlyMode(pi)) {
    return false;
  }

  return (
    pi.getAllTools().some((entry) => entry.name === CODEMODE_TOOL) && hasRegisteredHerdrTools(pi)
  );
}

export function registerHerdr(pi: HerdrRegistration, dependencies: HerdrDependencies): void {
  const { environment } = dependencies;

  if (!environment.active) {
    return;
  }

  const client = createHerdrClient(dependencies.createTransport(environment.endpoint));
  let shutdownController = new AbortController();

  registerTools(pi, client, environment.caller, () => shutdownController.signal);

  pi.on("session_start", () => {
    shutdownController = new AbortController();
    const active = pi.getActiveTools();

    if (shouldActivateCodemode(pi, active)) {
      pi.setActiveTools([...active, CODEMODE_TOOL]);
    }
  });

  pi.on("session_shutdown", () => {
    shutdownController.abort();
  });
}
