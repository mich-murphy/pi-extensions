import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest.ts";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.ts";
import { isCodemodeEnd, readCodemodeResult } from "./support/codemode-result.ts";
import { openPeer, reply } from "./support/peer.ts";
import { read, snapshot, splitPane } from "./support/rows.ts";

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const providerHelper = new URL("../../../test-support/scripted-model.ts", import.meta.url).href;
const manifest = fileURLToPath(
  new URL("../package.json", import.meta.resolve("@earendil-works/pi-coding-agent")),
);

const program = `
const docs = await api("herdr");
const snapDoc = await api("herdr.snapshot");
const splitDoc = await api("herdr.pane_split");
const initial = await tools.herdr.snapshot({});
const split = await tools.herdr.pane_split({ direction: "right" });
const pane_id = split.pane.pane_id;
await tools.herdr.pane_run({ pane_id, command: "npm test" });
const output = await tools.herdr.pane_read({ pane_id });
text(JSON.stringify({ docsLength: docs.length,
  splitHelp: docs.includes("pane_split") && docs.includes("direction"),
  promptHelp: docs.includes("agent_prompt") && docs.includes("target"),
  namedResultTypes: ["WorkspaceInfo", "TabInfo", "PaneInfo", "AgentInfo", "LayoutRect", "PaneLayout", "PaneReadResult"].filter(name => docs.includes("type " + name + " =")), snapshotHelp: snapDoc.includes("snapshot") && !snapDoc.includes("No matching tools"),
  splitDirectionHelp: /right or down/.test(splitDoc),
  splitDefaultsHelp: ["caller pane", "cwd", "focus=false"].every(value => splitDoc.includes(value)),
  caller: initial.caller.pane_id, split: pane_id, text: output.read.text }));`;

const responses = new Map<string, unknown>([
  ["session.snapshot", { type: "session_snapshot", snapshot }],
  ["pane.split", { type: "pane_info", pane: splitPane }],
  ["pane.send_input", { type: "ok" }],
  [
    "pane.read",
    { type: "pane_read", read: { ...read, pane_id: "w1:p2", workspace_id: "w1", tab_id: "w1:t1" } },
  ],
]);

const hasType = Schema.is(
  Schema.Struct({ type: Schema.String, success: Schema.optionalKey(Schema.Boolean) }),
);
const decodeTurn = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      tools: Schema.Array(Schema.String),
      messages: Schema.Array(
        Schema.Struct({
          role: Schema.String,
          sections: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
        }),
      ),
    }),
  ),
);
const decodeOutput = Schema.decodeUnknownSync(Schema.Struct({ docsLength: Schema.Number }));

function collectRpc(child: ReturnType<typeof spawn>) {
  const events: Array<unknown> = [];
  let buffered = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk;
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const event: unknown = JSON.parse(buffered.slice(0, newline));
      events.push(event);
      if (
        hasType(event) &&
        (event.type === "agent_settled" || (event.type === "response" && event.success === false))
      ) {
        child.stdin?.end();
      }
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  });
  return events;
}

function ofType(type: string) {
  return (event: unknown) => hasType(event) && event.type === type;
}
function hasCodemodeSection(message: {
  role: string;
  sections?: Readonly<Record<string, string | null>>;
}) {
  return message.role === "system" && message.sections?.codemode !== undefined;
}

const deadlineProbe = `
import net from "node:net";
import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))};
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
import { createSocketTransport } from ${JSON.stringify(new URL("../client.ts", import.meta.url).href)};

const cwd = process.cwd();
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: cwd, settingsManager,
  noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
await resourceLoader.reload();
const { session } = await createAgentSession({ cwd, agentDir: cwd, resourceLoader, settingsManager,
  sessionManager: SessionManager.inMemory(), noTools: "all" });
await session.bindExtensions({});
process.stdin.resume();

const connect = net.Socket.prototype.connect;
let held = 0;
net.Socket.prototype.connect = function () { held++; return this; };
try {
  const transport = createSocketTransport("in-memory");
  const failure = await Effect.runPromise(transport.request("agent.list", {}, { timeoutMs: 1 })).catch(error => error.message);
  if (failure !== "Herdr request agent.list timed out after 1ms") throw Error(String(failure));
  process.stdout.write(failure + "\\n");
  void Effect.runPromise(transport.request("agent.list", {}, { timeoutMs: 30000 }));
  process.stdout.write("Held requests: " + held + "\\n");
} finally {
  net.Socket.prototype.connect = connect;
  session.dispose();
  process.stdin.destroy();
}
`;

describe("Pi CLI integration", () => {
  test("Installed Pi RPC exposes Herdr discovery on the first turn and runs the split workflow offline", async () => {
    await using peer = await openPeer((exchange) => {
      reply(exchange, responses.get(exchange.request.method));
    });
    const provider = join(peer.dir, "provider.ts");
    const script = join(peer.dir, "script.json");
    const trace = join(peer.dir, "model.jsonl");
    await Promise.all([
      writeFile(
        provider,
        `import { registerScriptedProvider } from ${JSON.stringify(providerHelper)};\nexport default function(pi) { registerScriptedProvider(pi, { provider: "herdr-offline", api: "herdr-rpc-test", scriptEnv: "OFFLINE_SCRIPT", snapshotEnv: "OFFLINE_TRACE" }); }\n`,
      ),
      writeFile(script, JSON.stringify([[{ name: "codemode", arguments: { code: program } }], []])),
      writeFile(
        join(peer.dir, "settings.json"),
        JSON.stringify({ cacheWarming: "off", retry: { enabled: false } }),
      ),
    ]);
    const cli = join(dirname(manifest), readManifest(manifest).bin.pi);
    const child = spawn(
      process.execPath,
      [
        cli,
        "--offline",
        "--mode",
        "rpc",
        "--provider",
        "herdr-offline",
        "--model",
        "scripted",
        "--no-session",
        "--no-builtin-tools",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--no-context-files",
        "-e",
        "builtin:codemode",
        "-e",
        entry,
        "-e",
        provider,
      ],
      {
        cwd: peer.dir,
        env: {
          HOME: peer.dir,
          PI_OFFLINE: "1",
          PI_CODING_AGENT_DIR: peer.dir,
          PATH: dirname(process.execPath),
          HERDR_ENV: "1",
          HERDR_SOCKET_PATH: peer.endpoint,
          HERDR_WORKSPACE_ID: "w1",
          HERDR_TAB_ID: "w1:t1",
          HERDR_PANE_ID: "w1:p1",
          OFFLINE_SCRIPT: script,
          OFFLINE_TRACE: trace,
        },
        stdio: "pipe",
        signal: AbortSignal.timeout(4500),
      },
    );
    const events = collectRpc(child);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const closed = once(child, "close");
    child.stdin.write(
      '{"id":"herdr-smoke","type":"prompt","message":"Exercise the Herdr sandbox."}\n',
    );
    const exit = await closed;
    expect({ exit, stderr }).toMatchObject({ exit: [0, null] });
    expect(events.find(ofType("response"))).toMatchObject({
      type: "response",
      id: "herdr-smoke",
      command: "prompt",
      success: true,
    });
    expect(events.find(ofType("agent_settled"))).toMatchObject({
      aborted: false,
    });
    const rawTrace = await readFile(trace, "utf8");
    const first = decodeTurn(rawTrace.slice(0, rawTrace.indexOf("\n")));
    expect(first.tools).toContain("codemode");
    expect(first.tools).not.toContain("herdr__pane_split");
    const system = first.messages.find((message) => hasCodemodeSection(message));
    expect(system?.sections?.codemode).toContain("herdr");
    const result = readCodemodeResult(events.find((event) => isCodemodeEnd(event)));
    expect(result.isError).toBe(false);
    expect(result.header).toContain("Script completed");
    expect(decodeOutput(result.value).docsLength).toBeGreaterThan(1000);
    expect(result.value).toMatchObject({
      splitHelp: true,
      splitDirectionHelp: true,
      splitDefaultsHelp: true,
      promptHelp: true,
      namedResultTypes: [
        "WorkspaceInfo",
        "TabInfo",
        "PaneInfo",
        "AgentInfo",
        "LayoutRect",
        "PaneLayout",
        "PaneReadResult",
      ],
      snapshotHelp: true,
      caller: "w1:p1",
      split: "w1:p2",
      text: "all tests passed\n",
    });
    expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
      { id: "pi-herdr:1", method: "session.snapshot", params: {} },
      {
        id: "pi-herdr:2",
        method: "pane.split",
        params: {
          direction: "right",
          target_pane_id: "w1:p1",
          workspace_id: null,
          cwd: peer.dir,
          focus: false,
          ratio: null,
        },
      },
      {
        id: "pi-herdr:3",
        method: "pane.send_input",
        params: { pane_id: "w1:p2", text: "npm test", keys: ["enter"] },
      },
      {
        id: "pi-herdr:4",
        method: "pane.read",
        params: {
          pane_id: "w1:p2",
          source: "recent_unwrapped",
          lines: null,
          format: "text",
          strip_ansi: true,
        },
      },
    ]);
  });
  test("Herdr deadlines fire in a running Pi session without keeping its process alive", async () => {
    const dir = await mkdtempSocket("ph-deadline-");
    try {
      const child = spawn(process.execPath, ["--input-type=module", "--eval", deadlineProbe], {
        cwd: dir,
        env: {
          HOME: dir,
          PI_CODING_AGENT_DIR: dir,
          PI_OFFLINE: "1",
          PATH: dirname(process.execPath),
        },
        stdio: "pipe",
        signal: AbortSignal.timeout(3000),
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });
      let childError: Error | undefined;
      child.on("error", (error) => {
        childError = error;
      });
      const exit = await new Promise((resolve) => {
        child.once("close", (code, signal) => {
          resolve([code, signal]);
        });
      });
      expect({ exit, stdout, stderr, childError }).toMatchObject({
        childError: undefined,
        exit: [0, null],
        stdout: "Herdr request agent.list timed out after 1ms\nHeld requests: 2\n",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
