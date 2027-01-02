import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  AgentSessionEvent,
  ExtensionAPI,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { scriptedTurn } from "../../../test-support/scripted-turn.ts";
import { createAreas } from "../../pi-feedback/report-area.ts";
import { createSocketTransport } from "../client.ts";
import { registerHerdr } from "../herdr.ts";
import herdr from "../index.ts";
import {
  HerdrAbortedError,
  HerdrConnectionError,
  HerdrProtocolError,
  HerdrRpcError,
  HerdrTimeoutError,
} from "../protocol.ts";
import { isCodemodeEnd, readCodemodeResult } from "./support/codemode-result.ts";
import { openPeer, reply } from "./support/peer.ts";
import { capture, noCaller, registered } from "./support/registration.ts";
import { agent, read, snapshot, splitPane } from "./support/rows.ts";

function isolateHerdr(endpoint: string, flag?: string) {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("HERDR_"))) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HERDR_ENV", flag);
  vi.stubEnv("HERDR_SOCKET_PATH", ` ${endpoint} `);
}

describe("Herdr activation", () => {
  afterEach(() => vi.unstubAllEnvs());

  const expectedTools = [
    "herdr__agent_focus",
    "herdr__agent_get",
    "herdr__agent_list",
    "herdr__agent_prompt",
    "herdr__agent_read",
    "herdr__agent_send_keys",
    "herdr__agent_start",
    "herdr__agent_wait",
    "herdr__pane_close",
    "herdr__pane_focus",
    "herdr__pane_layout",
    "herdr__pane_list",
    "herdr__pane_read",
    "herdr__pane_rename",
    "herdr__pane_run",
    "herdr__pane_send_keys",
    "herdr__pane_send_text",
    "herdr__pane_split",
    "herdr__pane_wait_output",
    "herdr__snapshot",
    "herdr__tab_close",
    "herdr__tab_create",
    "herdr__workspace_close",
    "herdr__workspace_create",
  ];

  test("The Pi entrypoint registers nothing with only a socket path", async () => {
    await using peer = await openPeer();
    isolateHerdr(peer.endpoint);
    const fake = capture();
    herdr(fake.pi);
    expect(fake.tools.size).toBe(0);
    expect(fake.hooks.size).toBe(0);
    expect(peer.accepted).toStrictEqual([]);
  });

  test("The Pi entrypoint registers exactly the hidden Herdr catalog and uses the resolved endpoint without probing", async () => {
    await using peer = await openPeer((exchange) => {
      reply(exchange, { type: "pane_list", panes: [] });
    });
    isolateHerdr(peer.endpoint, "1");
    const entry: ExtensionFactory = herdr;
    expect(entry).toBe(herdr);
    const fake = capture();
    herdr(fake.pi);
    expect(fake.tools.size).toBe(24);
    expect(
      [...fake.tools.values()]
        .map(({ name, exposure, namespace }) => [name, exposure, namespace.name])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toStrictEqual(expectedTools.map((name) => [name, "codemode", "herdr"]));
    expect([...fake.hooks.keys()].toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
      "session_shutdown",
      "session_start",
    ]);
    expect(peer.accepted).toStrictEqual([]);
    await expect(fake.invoke("pane_list", {})).resolves.toStrictEqual({
      content: [{ type: "text", text: "0 pane(s)" }],
      details: undefined,
      structuredContent: { panes: [] },
    });
    expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
      { id: "pi-herdr:1", method: "pane.list", params: { workspace_id: null } },
    ]);
  });

  const execution = [
    "pane_run",
    "pane_send_text",
    "pane_send_keys",
    "agent_start",
    "agent_prompt",
    "agent_send_keys",
  ];
  const closing = ["pane_close", "tab_close", "workspace_close"];
  const stub = { request: () => Effect.succeed({}) };

  test.each(execution)("%s is marked destructive and open-world", (tool) => {
    expect(registered(stub).tools.get(`herdr__${tool}`)?.annotations).toStrictEqual({
      destructiveHint: true,
      openWorldHint: true,
      readOnlyHint: false,
      idempotentHint: false,
    });
  });

  test.each(closing)("%s is destructive and advises closing only work you created", (tool) => {
    const definition = registered(stub).tools.get(`herdr__${tool}`);
    expect(definition?.annotations).toStrictEqual({
      destructiveHint: true,
      openWorldHint: false,
      readOnlyHint: false,
      idempotentHint: false,
    });
    expect(definition?.promptGuidelines).toStrictEqual([
      "Only close Herdr panes, tabs, or workspaces you created unless explicitly asked.",
    ]);
  });

  test("Snapshot is read-only and pane focus is idempotent but not read-only", () => {
    const { tools } = registered(stub);
    expect(tools.get("herdr__snapshot")?.annotations).toStrictEqual({
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: true,
      idempotentHint: true,
    });
    expect(tools.get("herdr__pane_focus")?.annotations).toStrictEqual({
      destructiveHint: false,
      openWorldHint: false,
      readOnlyHint: false,
      idempotentHint: true,
    });
  });

  test.each([
    [
      "Session start enables codemode with no built-in tools",
      [],
      true,
      undefined,
      [["codemode"]],
      ["codemode"],
    ],
    [
      "Session start appends codemode to the active tools in default mode",
      ["read", "bash"],
      true,
      undefined,
      [["read", "bash", "codemode"]],
      ["codemode"],
    ],
    [
      "Session start appends codemode in explicit on mode",
      ["read", "bash"],
      true,
      "on",
      [["read", "bash", "codemode"]],
      ["codemode"],
    ],
    [
      "Session start does not add an unregistered codemode tool",
      ["read", "bash"],
      false,
      "on",
      [],
      [],
    ],
    [
      "Session start does not reactivate an already active codemode tool",
      ["read", "codemode"],
      true,
      "on",
      [],
      [],
    ],
    [
      "Session start leaves read and bash alone in only mode",
      ["read", "bash"],
      true,
      "only",
      [],
      [],
    ],
    ["Session start leaves an empty tool list alone in only mode", [], true, "only", [], []],
  ] as const)("%s", (_title, initial, hasCodemode, mode, changes, addedTool) => {
    const fake = capture([...initial], hasCodemode, mode);
    registerHerdr(fake.pi, {
      environment: { active: true, endpoint: "in-memory", caller: noCaller },
      createTransport: () => stub,
    });
    fake.emit("session_start");
    expect(fake.changes).toStrictEqual(changes);
    expect(fake.pi.getActiveTools()).toStrictEqual([...initial, ...addedTool]);
  });
});

const byCall = (controller: AbortController, _shutdown: () => void) => {
  controller.abort();
};
const byShutdown = (_controller: AbortController, shutdown: () => void) => {
  shutdown();
};
const withSignal = (controller: AbortController) => controller.signal;
const withoutSignal = (_controller: AbortController) => undefined;

describe("Herdr tool cancellation and connection failure", () => {
  test.each([
    [
      "A pre-aborted pane list never opens a socket",
      "pane_list",
      {},
      "pane.list",
      "Herdr request pane.list was cancelled",
    ],
    [
      "A pre-aborted workspace close never opens a socket",
      "workspace_close",
      { workspace_id: "w2" },
      "workspace.close",
      "Herdr request workspace.close was cancelled",
    ],
  ] as const)("%s", async (_title, name, input, method, message) => {
    await using peer = await openPeer();
    const fake = registered(createSocketTransport(peer.endpoint));
    const pending = fake.invoke(name, input, { signal: AbortSignal.abort() });
    await expect(pending).rejects.toStrictEqual(new HerdrAbortedError({ method }));
    await expect(pending).rejects.toHaveProperty("message", message);
    expect(peer.accepted).toStrictEqual([]);
    expect(peer.exchanges).toStrictEqual([]);
  });

  test.each([
    ["Call abort cancels a pending pane list without retrying", byCall, withSignal, true],
    [
      "Session shutdown cancels a pending pane list with no call signal",
      byShutdown,
      withoutSignal,
      false,
    ],
    [
      "Session shutdown cancels a pending pane list even with a live call signal",
      byShutdown,
      withSignal,
      false,
    ],
  ] as const)("%s", async (_title, cancel, signal, aborted) => {
    await using peer = await openPeer();
    const fake = registered(createSocketTransport(peer.endpoint));
    const controller = new AbortController();
    const pending = fake.invoke("pane_list", {}, { signal: signal(controller) });
    const exchange = await peer.next();
    cancel(controller, () => {
      fake.emit("session_shutdown");
    });
    reply(exchange, { type: "pane_list", panes: [] });
    await expect(pending).rejects.toStrictEqual(new HerdrAbortedError({ method: "pane.list" }));
    await expect(pending).rejects.toMatchObject({
      _tag: "HerdrAbortedError",
      message: "Herdr request pane.list was cancelled",
    });
    await exchange.closed;
    expect(controller.signal.aborted).toBe(aborted);
    expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
      { id: "pi-herdr:1", method: "pane.list", params: { workspace_id: null } },
    ]);
    expect(peer.accepted).toHaveLength(1);
    fake.emit("session_start");
    const fresh = fake.invoke("pane_list", {});
    const second = await peer.next();
    reply(second, { type: "pane_list", panes: [] });
    await expect(fresh).resolves.toStrictEqual({
      content: [{ type: "text", text: "0 pane(s)" }],
      details: undefined,
      structuredContent: { panes: [] },
    });
    await second.closed;
    expect(second.request).toStrictEqual({
      id: "pi-herdr:2",
      method: "pane.list",
      params: { workspace_id: null },
    });
  });

  test(
    "Shutdown closes a held output wait without a call signal or deadline",
    { timeout: 250 },
    async () => {
      await using peer = await openPeer();
      const fake = registered(createSocketTransport(peer.endpoint));
      const pending = fake.invoke("pane_wait_output", { pane_id: "w2:p3", match: "ok" });
      const exchange = await peer.next();
      expect(exchange.request).toStrictEqual({
        id: "pi-herdr:1",
        method: "pane.wait_for_output",
        params: {
          pane_id: "w2:p3",
          source: "recent_unwrapped",
          match: { type: "substring", value: "ok" },
          lines: null,
          strip_ansi: true,
          timeout_ms: null,
        },
      });
      fake.emit("session_shutdown");
      reply(exchange, { type: "ok" });
      await expect(pending).rejects.toStrictEqual(
        new HerdrAbortedError({ method: "pane.wait_for_output" }),
      );
      await expect(pending).rejects.toHaveProperty(
        "message",
        "Herdr request pane.wait_for_output was cancelled",
      );
      await exchange.closed;
      expect(peer.accepted).toHaveLength(1);
    },
  );

  test('Connection to private endpoint "missing.sock" fails as a typed connection error', async () => {
    await using peer = await openPeer();
    const endpoint = join(peer.dir, "missing.sock");
    const transport = createSocketTransport(endpoint);
    const fake = registered({
      request: (method, params, options) =>
        transport.request(method, params, { ...options, timeoutMs: 500 }),
    });
    const pending = fake.invoke("agent_list", {});
    await expect(pending).rejects.toBeInstanceOf(HerdrConnectionError);
    await expect(pending).rejects.toMatchObject({ _tag: "HerdrConnectionError", endpoint });
    await expect(pending).rejects.toHaveProperty(
      "message",
      `Herdr socket error (${endpoint}): connect ENOENT ${endpoint}`,
    );
    expect(peer.accepted).toStrictEqual([]);
  });
});

const input = { pane_id: "w1:p2", match: "ok" };
const waitMeta = { pane_id: "w8:p4", revision: 94 };
const display = (text: string, structuredContent: unknown) => ({
  content: [{ type: "text", text }],
  details: undefined,
  structuredContent,
});
const hugeLine = `old:${"x".repeat(71_200)}:new`;

describe("Herdr output and failures", () => {
  test.each([
    [
      "Wait display prefers a nonempty matched line",
      { matched_line: "short" },
      read,
      "short",
      "short",
    ],
    [
      "An empty matched line falls back to read output",
      { matched_line: "" },
      read,
      "all tests passed\n",
      "",
    ],
    [
      "A null matched line falls back to read output",
      { matched_line: null },
      read,
      "all tests passed\n",
      null,
    ],
    ["An absent matched line falls back to read output", {}, read, "all tests passed\n", null],
    [
      "Empty match and read output fall back to the returned pane ID",
      { matched_line: "" },
      { ...read, text: "" },
      "Matched output in w8:p4",
      "",
    ],
    [
      "Wait display byte clipping keeps the newest tail but not in structured matched line",
      { matched_line: hugeLine },
      read,
      `${"x".repeat(51_196)}:new\n\n[Output truncated to last 1 of 1 lines]`,
      hugeLine,
    ],
  ] as const)("%s", async (_title, line, returnedRead, text, matched_line) => {
    const fake = registered({
      request: () =>
        Effect.succeed({ type: "output_matched", ...waitMeta, ...line, read: returnedRead }),
    });
    await expect(fake.invoke("pane_wait_output", input)).resolves.toStrictEqual(
      display(text, { ...waitMeta, matched_line, read: returnedRead }),
    );
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(51_456);
  });

  const numberedLines = Array.from({ length: 4000 }, (_, index) => `line ${index} padding-bytes`);
  const numberedRead = { ...read, text: numberedLines.join("\n") };
  const cjkLine = "界".repeat(21);
  const boundary = `${`${cjkLine}\n`.repeat(8191)}${cjkLine}!`;
  const boundaryRead = { ...read, text: boundary };
  const oversizedRead = { ...read, text: `${"earlier output\n".repeat(1000)}${boundary}` };
  const cappedRead = { ...boundaryRead, truncated: true };
  const cjkTail = `${`${cjkLine}\n`.repeat(799)}${cjkLine}!`;
  const serverClipped = { ...read, truncated: true };

  test.each([
    [
      "Pane read display keeps the newest 2000 lines without cutting structured text",
      "pane_read",
      { pane_id: "w1:p2" },
      numberedRead,
      `${numberedLines.slice(2000).join("\n")}\n\n[Output truncated to last 2000 of 4000 lines]`,
      numberedRead,
    ],
    [
      "Pane read preserves structured UTF-8 text at exactly 512 KiB",
      "pane_read",
      { pane_id: "w1:p2" },
      boundaryRead,
      `${cjkTail}\n\n[Output truncated to last 800 of 8192 lines]`,
      boundaryRead,
    ],
    [
      "Pane read caps oversized structured UTF-8 text at its newest 512 KiB",
      "pane_read",
      { pane_id: "w1:p2" },
      oversizedRead,
      `${cjkTail}\n\n[Output truncated to last 800 of 9192 lines]`,
      cappedRead,
    ],
    [
      "Agent read caps structured text separately from display",
      "agent_read",
      { target: "helper" },
      oversizedRead,
      `${cjkTail}\n\n[Output truncated to last 800 of 9192 lines]`,
      cappedRead,
    ],
    [
      "Agent read preserves the server truncation flag below either cap",
      "agent_read",
      { target: "helper" },
      serverClipped,
      "all tests passed\n",
      serverClipped,
    ],
  ] as const)("%s", async (_title, tool, params, returnedRead, text, expected) => {
    const fake = registered({
      request: () => Effect.succeed({ type: "pane_read", read: returnedRead }),
    });
    await expect(fake.invoke(tool, params)).resolves.toStrictEqual(
      display(text, { read: expected }),
    );
  });

  test("Output wait caps its nested read even when displaying a short match", async () => {
    const fake = registered({
      request: () =>
        Effect.succeed({
          type: "output_matched",
          ...waitMeta,
          matched_line: "ok",
          read: oversizedRead,
        }),
    });
    expect(Buffer.byteLength(boundary)).toBe(524_288);
    await expect(fake.invoke("pane_wait_output", input)).resolves.toStrictEqual(
      display("ok", { ...waitMeta, matched_line: "ok", read: cappedRead }),
    );
  });

  test.each([
    ["Output wait refuses to dispatch without a matcher", { pane_id: "w1:p2" }],
    [
      "Output wait refuses to dispatch with both kinds of matcher",
      { pane_id: "w1:p2", match: "a", regex: "b" },
    ],
  ] as const)("%s", async (_title, params) => {
    const request = vi.fn<() => Effect.Effect<unknown>>(() => Effect.succeed({}));
    const fake = registered({ request });
    await expect(fake.invoke("pane_wait_output", params)).rejects.toThrow(
      "Provide exactly one of match or regex",
    );
    expect(request).not.toHaveBeenCalled();
  });

  test("An unstringifiable transport defect becomes a useful Error", async () => {
    const fake = registered({ request: () => Effect.die(Object.create(null)) });
    const error = await fake
      .invoke("workspace_close", { workspace_id: "w2" })
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error).toHaveProperty("message", "Unknown Herdr error");
  });

  test("Output wait preserves a typed timeout rather than reporting a match", async () => {
    const timeout = new HerdrTimeoutError({ method: "pane.wait_for_output", timeoutMs: 15_000 });
    const fake = registered({ request: () => Effect.fail(timeout) });
    const pending = fake.invoke("pane_wait_output", input);
    await expect(pending).rejects.toBe(timeout);
    await expect(pending).rejects.toHaveProperty(
      "message",
      "Herdr request pane.wait_for_output timed out after 15000ms",
    );
  });

  test.each([
    [
      "Pane list rejects an acknowledgement in place of a list",
      "pane_list",
      {},
      "pane.list",
      { workspace_id: null },
      { type: "ok" },
      'Herdr protocol error for pane.list: unexpected result: SchemaError(Expected "pane_list"\n  at ["type"])',
    ],
    [
      "Workspace close rejects a list in place of an acknowledgement",
      "workspace_close",
      { workspace_id: "w2" },
      "workspace.close",
      { workspace_id: "w2", close_group: false },
      { type: "pane_list", panes: [] },
      'Herdr protocol error for workspace.close: unexpected result: SchemaError(Expected "ok"\n  at ["type"])',
    ],
  ] as const)("%s", async (_title, tool, params, method, wireParams, response, message) => {
    await using peer = await openPeer((exchange) => {
      reply(exchange, response);
    });
    const result = registered(createSocketTransport(peer.endpoint)).invoke(tool, params);
    await expect(result).rejects.toBeInstanceOf(HerdrProtocolError);
    await expect(result).rejects.toHaveProperty("method", method);
    await expect(result).rejects.toHaveProperty("message", message);
    expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
      { id: "pi-herdr:1", method, params: wireParams },
    ]);
  });

  test("A server rejection of a prompt is not reported as success", async () => {
    await using peer = await openPeer(({ request, socket }) =>
      socket.write(
        `${JSON.stringify({ id: request.id, error: { code: "agent_blocked", message: "Waiting on approval" } })}\n`,
      ),
    );
    const fake = registered(createSocketTransport(peer.endpoint));
    const pending = fake.invoke("agent_prompt", { target: "reviewer", text: "hello" });
    await expect(pending).rejects.toStrictEqual(
      new HerdrRpcError({
        method: "agent.prompt",
        code: "agent_blocked",
        detail: "Waiting on approval",
      }),
    );
    await expect(pending).rejects.toHaveProperty(
      "message",
      "Herdr agent.prompt failed [agent_blocked]: Waiting on approval",
    );
    expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
      {
        id: "pi-herdr:1",
        method: "agent.prompt",
        params: { target: "reviewer", text: "hello", wait: null },
      },
    ]);
  });
});

const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
const packagesDir = fileURLToPath(new URL("../../", import.meta.url));

function isolate(dir: string, endpoint: string, enabled?: "1") {
  for (const name of Object.keys(process.env).filter((key) => key.startsWith("HERDR_"))) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HOME", dir);
  vi.stubEnv("PI_OFFLINE", "1");
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.stubEnv("HERDR_SOCKET_PATH", endpoint);
  vi.stubEnv("HERDR_ENV", enabled);
}

async function resources(dir: string, extensionFactories: Array<ExtensionFactory>) {
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    additionalExtensionPaths: [entry],
    extensionFactories,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  expect(loader.getExtensions().errors).toStrictEqual([]);
  expect(loader.getExtensions().extensions.map(({ resolvedPath }) => resolvedPath)).toContain(
    entry,
  );
  return { loader, settingsManager };
}

describe("Pi codemode sessions", () => {
  afterEach(() => vi.unstubAllEnvs());
  test.each([
    [
      "Loading pi-herdr from disk outside Herdr contributes no feedback area",
      undefined,
      ["pi", "instructions", "environment"],
    ],
    [
      "Loading pi-herdr from disk inside Herdr contributes its feedback area",
      "1",
      ["pi", "instructions", "environment", "pi-herdr"],
    ],
  ] as const)("%s", async (_title, enabled, areas) => {
    await using peer = await openPeer();
    isolate(peer.dir, peer.endpoint, enabled);
    const apis: Array<ExtensionAPI> = [];
    const { loader, settingsManager } = await resources(peer.dir, [
      (pi) => {
        apis.push(pi);
      },
    ]);
    const { session } = await createAgentSession({
      cwd: peer.dir,
      agentDir: peer.dir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(),
      noTools: "builtin",
    });
    try {
      await session.bindExtensions({});
      const [pi] = apis;
      assert.ok(pi);
      expect(createAreas(pi, { packagesDir, ownPackages: ["pi-herdr"] }).list()).toStrictEqual(
        areas,
      );
      expect(peer.exchanges).toStrictEqual([]);
      expect(peer.accepted).toStrictEqual([]);
    } finally {
      session.dispose();
    }
  });

  const program = `
const h = tools.herdr;
const doc = await api("herdr");
const snap = await h.snapshot({});
const split = await h.pane_split({ direction: "right" });
const pane_id = split.pane.pane_id;
const [invalid] = await Promise.allSettled([h.pane_send_keys({ pane_id, keys: [] })]);
await h.pane_run({ pane_id, command: "echo ok" });
const matched = await h.pane_wait_output({ pane_id, match: "ok" });
const output = await h.pane_read({ pane_id });
const renamed = await h.pane_rename({ pane_id, label: "worker" });
const started = await h.agent_start({ pane_id, kind: "codex", name: "reviewer" });
const target = started.agent.pane_id;
const prompted = await h.agent_prompt({ target, text: "hi", wait: true });
const idle = await h.agent_wait({ target, until: ["idle"], timeout_ms: 5000 });
const agentRead = await h.agent_read({ target });
const got = await h.agent_get({ target });
const listed = await h.agent_list({});
const closed = await h.pane_close({ pane_id });
text(JSON.stringify({
  same: h.snapshot === tools.herdr__snapshot, namedType: doc.includes("type PaneInfo ="), invalidKeys: invalid.status,
  panes: snap.panes.map(p => p.pane_id), agents: snap.agents.map(a => a.terminal_id), pane_id,
  matched: matched.matched_line, text: output.read.text, label: renamed.pane.label,
  kind: started.agent.agent, prompted: prompted.agent.agent_status, idle: idle.agent.agent_status, completion: idle.agent.completion_seq,
  agentText: agentRead.read.text, got: got.agent.terminal_id, listed: listed.agents.map(a => a.terminal_id), closed: closed.ok
}));`;

  const provider: ExtensionFactory = (pi) => {
    pi.registerProvider("herdr-offline", {
      name: "Offline test",
      api: "herdr-sdk-test",
      baseUrl: "scripted://offline",
      apiKey: "offline",
      models: [
        {
          id: "scripted",
          name: "Scripted",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 8192,
        },
      ],
      streamSimple: (model, context) =>
        scriptedTurn(
          model,
          context.messages.some(({ role }) => role === "assistant")
            ? []
            : [
                {
                  type: "toolCall",
                  id: "sdk-codemode",
                  name: "codemode",
                  arguments: { code: program },
                },
              ],
          "Done.",
        ),
    });
  };

  const idleAgent = {
    ...agent,
    agent_status: "idle",
    completion_seq: 73,
    interactive_ready: true,
    launch_pending: false,
  };
  const shellRead = {
    ...read,
    pane_id: "w1:p2",
    workspace_id: "w1",
    tab_id: "w1:t1",
    text: "ok\n",
  };
  const coderRead = { ...shellRead, text: "agent output\n", revision: 101 };
  const responses = new Map<string, unknown>([
    ["session.snapshot", { type: "session_snapshot", snapshot }],
    ["pane.split", { type: "pane_info", pane: splitPane }],
    ["pane.send_input", { type: "ok" }],
    [
      "pane.wait_for_output",
      {
        type: "output_matched",
        pane_id: "w1:p2",
        revision: 94,
        matched_line: "ok",
        read: shellRead,
      },
    ],
    ["pane.read", { type: "pane_read", read: shellRead }],
    ["pane.rename", { type: "pane_info", pane: { ...splitPane, label: "worker" } }],
    ["agent.start", { type: "agent_started", agent, argv: ["codex"] }],
    ["agent.prompt", { type: "agent_prompted", agent }],
    ["agent.wait", { type: "agent_info", agent: idleAgent }],
    ["agent.read", { type: "pane_read", read: coderRead }],
    ["agent.get", { type: "agent_info", agent: idleAgent }],
    ["agent.list", { type: "agent_list", agents: [idleAgent] }],
    ["pane.close", { type: "ok" }],
  ]);

  test("A Pi codemode script composes pane and agent actions using returned targets and the shared namespace helpers", async () => {
    await using peer = await openPeer((exchange) => {
      reply(exchange, responses.get(exchange.request.method));
    });
    isolate(peer.dir, peer.endpoint, "1");
    vi.stubEnv("HERDR_WORKSPACE_ID", "w1");
    vi.stubEnv("HERDR_TAB_ID", "w1:t1");
    vi.stubEnv("HERDR_PANE_ID", "w1:p1");
    const { loader, settingsManager } = await resources(peer.dir, [
      createCodemodeExtension({ models: false }),
      provider,
    ]);
    const { session } = await createAgentSession({
      cwd: peer.dir,
      agentDir: peer.dir,
      resourceLoader: loader,
      settingsManager,
      sessionManager: SessionManager.inMemory(),
      noTools: "builtin",
    });
    const events: Array<AgentSessionEvent> = [];
    const unsubscribe = session.subscribe((event) => {
      events.push(event);
    });
    try {
      await session.bindExtensions({});
      expect(session.getActiveToolNames()).toStrictEqual(["codemode"]);
      const model = session.modelRuntime.getModel("herdr-offline", "scripted");
      assert.ok(model);
      await session.setModel(model);
      expect(session.model).toMatchObject({ provider: "herdr-offline", id: "scripted" });
      await session.prompt("Exercise the Herdr sandbox.");
      const result = readCodemodeResult(events.find((event) => isCodemodeEnd(event)));
      expect(result.isError).toBe(false);
      expect(result.header).toContain("Script completed");
      expect(result.value).toStrictEqual({
        same: true,
        namedType: true,
        invalidKeys: "rejected",
        panes: ["w1:p1", "w1:p2", "w2:p3"],
        agents: ["term-42", "term-79"],
        pane_id: "w1:p2",
        matched: "ok",
        text: "ok\n",
        label: "worker",
        kind: "codex",
        prompted: "blocked",
        idle: "idle",
        completion: 73,
        agentText: "agent output\n",
        got: "term-42",
        listed: ["term-42"],
        closed: true,
      });
      const cwd = peer.dir;
      expect(peer.exchanges.map(({ request }) => request)).toStrictEqual([
        { id: "pi-herdr:1", method: "session.snapshot", params: {} },
        {
          id: "pi-herdr:2",
          method: "pane.split",
          params: {
            direction: "right",
            target_pane_id: "w1:p1",
            workspace_id: null,
            cwd,
            focus: false,
            ratio: null,
          },
        },
        {
          id: "pi-herdr:3",
          method: "pane.send_input",
          params: { pane_id: "w1:p2", text: "echo ok", keys: ["enter"] },
        },
        {
          id: "pi-herdr:4",
          method: "pane.wait_for_output",
          params: {
            pane_id: "w1:p2",
            source: "recent_unwrapped",
            match: { type: "substring", value: "ok" },
            lines: null,
            strip_ansi: true,
            timeout_ms: null,
          },
        },
        {
          id: "pi-herdr:5",
          method: "pane.read",
          params: {
            pane_id: "w1:p2",
            source: "recent_unwrapped",
            lines: null,
            format: "text",
            strip_ansi: true,
          },
        },
        { id: "pi-herdr:6", method: "pane.rename", params: { pane_id: "w1:p2", label: "worker" } },
        {
          id: "pi-herdr:7",
          method: "agent.start",
          params: { name: "reviewer", kind: "codex", pane_id: "w1:p2", args: [], timeout_ms: null },
        },
        {
          id: "pi-herdr:8",
          method: "agent.prompt",
          params: { target: "w1:p2", text: "hi", wait: { timeout_ms: null } },
        },
        {
          id: "pi-herdr:9",
          method: "agent.wait",
          params: { target: "w1:p2", timeout_ms: 5000, until: ["idle"] },
        },
        {
          id: "pi-herdr:10",
          method: "agent.read",
          params: {
            target: "w1:p2",
            source: "recent_unwrapped",
            lines: null,
            format: "text",
            strip_ansi: true,
          },
        },
        { id: "pi-herdr:11", method: "agent.get", params: { target: "w1:p2" } },
        { id: "pi-herdr:12", method: "agent.list", params: {} },
        { id: "pi-herdr:13", method: "pane.close", params: { pane_id: "w1:p2" } },
      ]);
    } finally {
      unsubscribe();
      session.dispose();
    }
  });
});
