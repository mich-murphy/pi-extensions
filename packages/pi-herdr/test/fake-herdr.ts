import { rm } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import { Schema } from "effect";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.ts";

const IncomingRequest = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  params: Schema.Record(Schema.String, Schema.Json),
});

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(IncomingRequest));

export type RecordedRequest = typeof IncomingRequest.Type;

export type RequestHandler = (
  request: RecordedRequest,
  socket: net.Socket,
) => string | undefined | Promise<string | undefined>;

export const SAMPLE_WORKSPACE = {
  workspace_id: "w1",
  number: 1,
  label: "main",
  focused: true,
  pane_count: 1,
  tab_count: 1,
  active_tab_id: "w1:t1",
  agent_status: "idle",
  tokens: {},
  worktree: null,
} as const;

export const SAMPLE_TAB = {
  tab_id: "w1:t1",
  workspace_id: "w1",
  number: 1,
  label: "shell",
  focused: true,
  pane_count: 1,
  agent_status: "idle",
} as const;

export const SAMPLE_PANE = {
  pane_id: "w1:p1",
  terminal_id: "term-1",
  workspace_id: "w1",
  tab_id: "w1:t1",
  focused: true,
  agent_status: "idle",
  revision: 3,
  label: "main",
  title: "zsh",
  terminal_title: "zsh",
  terminal_title_stripped: "zsh",
  cwd: "/repo",
  foreground_cwd: "/repo",
  agent: null,
  display_agent: null,
  restore_error: null,
  agent_session: null,
  state_labels: {},
  tokens: {},
} as const;

const SAMPLE_SPLIT_PANE = {
  ...SAMPLE_PANE,
  pane_id: "w1:p2",
  terminal_id: "term-2",
  focused: false,
  label: "worker",
} as const;

export const SAMPLE_AGENT = {
  terminal_id: "term-2",
  agent_status: "idle",
  workspace_id: "w1",
  tab_id: "w1:t1",
  pane_id: "w1:p2",
  focused: false,
  revision: 4,
  name: "reviewer",
  agent: "codex",
  display_agent: "Codex",
  title: "codex",
  terminal_title: "codex",
  terminal_title_stripped: "codex",
  cwd: "/repo",
  foreground_cwd: "/repo",
  interactive_ready: true,
  launch_pending: false,
  completion_seq: 1,
  state_change_seq: 2,
  agent_session: null,
  state_labels: {},
  tokens: {},
} as const;

const SAMPLE_LAYOUT = {
  workspace_id: "w1",
  tab_id: "w1:t1",
  zoomed: false,
  area: { x: 0, y: 0, width: 160, height: 48 },
  focused_pane_id: "w1:p1",
  panes: [{ pane_id: "w1:p1", focused: true, rect: { x: 0, y: 0, width: 160, height: 48 } }],
  splits: [],
} as const;

export const SAMPLE_READ = {
  pane_id: "w1:p2",
  workspace_id: "w1",
  tab_id: "w1:t1",
  source: "recent_unwrapped",
  format: "text",
  text: "all tests passed\n",
  revision: 5,
  truncated: false,
} as const;

const OK_RESULT = { type: "ok" } as const;

const DEFAULT_HANDLERS = new Map<string, (request: RecordedRequest) => Schema.Json>([
  ["ping", () => ({ type: "pong", version: "0.9.5", protocol: 22 })],
  [
    "session.snapshot",
    () => ({
      type: "session_snapshot",
      snapshot: {
        version: "0.9.5",
        protocol: 22,
        focused_workspace_id: "w1",
        focused_tab_id: "w1:t1",
        focused_pane_id: "w1:p1",
        workspaces: [SAMPLE_WORKSPACE],
        tabs: [SAMPLE_TAB],
        panes: [SAMPLE_PANE, SAMPLE_SPLIT_PANE],
        layouts: [SAMPLE_LAYOUT],
        agents: [SAMPLE_AGENT],
      },
    }),
  ],
  [
    "workspace.create",
    () => ({
      type: "workspace_created",
      workspace: { ...SAMPLE_WORKSPACE, workspace_id: "w2", number: 2 },
      tab: { ...SAMPLE_TAB, tab_id: "w2:t1", workspace_id: "w2" },
      root_pane: { ...SAMPLE_PANE, pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1" },
    }),
  ],
  [
    "tab.create",
    () => ({
      type: "tab_created",
      tab: { ...SAMPLE_TAB, tab_id: "w1:t2", number: 2 },
      root_pane: { ...SAMPLE_PANE, pane_id: "w1:p3", tab_id: "w1:t2" },
    }),
  ],
  ["pane.list", () => ({ type: "pane_list", panes: [SAMPLE_PANE, SAMPLE_SPLIT_PANE] })],
  ["pane.layout", () => ({ type: "pane_layout", layout: SAMPLE_LAYOUT })],
  ["pane.split", () => ({ type: "pane_info", pane: SAMPLE_SPLIT_PANE })],
  ["pane.focus", () => ({ type: "pane_info", pane: SAMPLE_SPLIT_PANE })],
  [
    "pane.rename",
    (request) => ({
      type: "pane_info",
      pane: { ...SAMPLE_SPLIT_PANE, label: request.params.label ?? null },
    }),
  ],
  [
    "pane.read",
    (request) => ({
      type: "pane_read",
      read: {
        ...SAMPLE_READ,
        source: request.params.source ?? "recent_unwrapped",
        format: request.params.format ?? "text",
      },
    }),
  ],
  [
    "agent.read",
    (request) => ({
      type: "pane_read",
      read: {
        ...SAMPLE_READ,
        source: request.params.source ?? "recent_unwrapped",
        format: request.params.format ?? "text",
      },
    }),
  ],
  [
    "pane.wait_for_output",
    () => ({
      type: "output_matched",
      pane_id: "w1:p2",
      revision: 6,
      matched_line: "all tests passed",
      read: SAMPLE_READ,
    }),
  ],
  ["agent.list", () => ({ type: "agent_list", agents: [SAMPLE_AGENT] })],
  ["agent.get", () => ({ type: "agent_info", agent: SAMPLE_AGENT })],
  ["agent.wait", () => ({ type: "agent_info", agent: SAMPLE_AGENT })],
  ["agent.focus", () => ({ type: "agent_info", agent: SAMPLE_AGENT })],
  ["agent.start", () => ({ type: "agent_started", agent: SAMPLE_AGENT, argv: ["codex"] })],
  ["agent.prompt", () => ({ type: "agent_prompted", agent: SAMPLE_AGENT })],
  ["workspace.close", () => OK_RESULT],
  ["tab.close", () => OK_RESULT],
  ["pane.send_input", () => OK_RESULT],
  ["pane.send_text", () => OK_RESULT],
  ["pane.send_keys", () => OK_RESULT],
  ["pane.close", () => OK_RESULT],
  ["agent.send_keys", () => OK_RESULT],
]);

export function defaultHerdrResult(request: RecordedRequest): Schema.Json | undefined {
  const handler = DEFAULT_HANDLERS.get(request.method);

  return handler === undefined ? undefined : handler(request);
}

export type FakeHerdrServer = {
  readonly socketPath: string;
  readonly requests: Array<RecordedRequest>;
  readonly setHandler: (handler: RequestHandler | undefined) => void;
  readonly close: () => Promise<void>;
};

export async function startFakeHerdrServer(): Promise<FakeHerdrServer> {
  const dir = await mkdtempSocket("herdr-");
  const socketPath = join(dir, "herdr.sock");
  const requests: Array<RecordedRequest> = [];
  let customHandler: RequestHandler | undefined;

  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffer = "";

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");

      if (newline === -1) {
        return;
      }

      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const request = decodeRequest(line);
      requests.push(request);

      void (async () => {
        if (customHandler !== undefined) {
          const custom = await customHandler(request, socket);

          if (custom !== undefined) {
            socket.write(custom);
          }

          return;
        }

        const result = defaultHerdrResult(request);

        if (result === undefined) {
          socket.write(
            `${JSON.stringify({
              id: request.id,
              error: { code: "unknown_method", message: `Unknown method ${request.method}` },
            })}\n`,
          );

          return;
        }

        socket.write(`${JSON.stringify({ id: request.id, result })}\n`);
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });

  return {
    socketPath,
    requests,
    setHandler: (handler) => {
      customHandler = handler;
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}
