import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Value } from "typebox/value";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, test } from "vitest";
import { createSocketTransport, resolveHerdrEnvironment } from "../client.ts";
import { registerHerdr } from "../herdr.ts";
import type { HerdrRegistration } from "../herdr.ts";
import piHerdr from "../index.ts";
import { SAMPLE_PANE, SAMPLE_READ, startFakeHerdrServer } from "./fake-herdr.ts";
import type { FakeHerdrServer } from "./fake-herdr.ts";
import { createFakeHost, requireTool } from "./property-helpers.ts";

const CODEMODE_MAX_READ_BYTES = 512 * 1024;

const ReadEnvelope = Schema.Struct({
  read: Schema.Struct({
    text: Schema.String,
    truncated: Schema.Boolean,
  }),
});

const decodeReadEnvelope = Schema.decodeUnknownSync(ReadEnvelope);
const ack = (text: string) => ({
  content: [{ type: "text", text }],
  structuredContent: { ok: true },
});

const TARGETS: ReadonlySet<string> = new Set(["workspace_id", "tab_id", "pane_id", "target"]);

function targetOf(params: Schema.JsonObject) {
  return Object.fromEntries(Object.entries(params).filter(([name]) => TARGETS.has(name)));
}

function registerWithSocket(
  host: ReturnType<typeof createFakeHost>,
  socketPath: string,
  envOverrides: Readonly<Record<string, string | undefined>> = {},
): void {
  const environment = resolveHerdrEnvironment({
    HERDR_ENV: "1",
    HERDR_SOCKET_PATH: socketPath,
    HERDR_WORKSPACE_ID: "w1",
    HERDR_TAB_ID: "w1:t1",
    HERDR_PANE_ID: "w1:p1",
    ...envOverrides,
  });

  registerHerdr(host.pi, {
    environment,
    createTransport: createSocketTransport,
  });
}

describe("pi-herdr", () => {
  let server: FakeHerdrServer;

  beforeAll(async () => {
    server = await startFakeHerdrServer();
  });

  beforeEach(() => {
    server.requests.length = 0;
    server.setHandler(undefined);
  });

  afterAll(async () => {
    await server.close();
  });

  test("matches Pi's ExtensionAPI registration surface", () => {
    expectTypeOf<ExtensionAPI>().toExtend<HerdrRegistration>();
  });

  test("default entrypoint loads cleanly when invoked", () => {
    const host = createFakeHost();
    piHerdr(host.pi);
    expect(host.tools.size).toBeGreaterThanOrEqual(0);
  });

  test("resolves inactive outside Herdr and formats Windows named pipes", () => {
    expect(resolveHerdrEnvironment({})).toStrictEqual({ active: false });
    expect(resolveHerdrEnvironment({ HERDR_SOCKET_PATH: "/tmp/herdr.sock" })).toStrictEqual({
      active: false,
    });
    expect(resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "   " })).toStrictEqual({
      active: false,
    });
    expect(
      resolveHerdrEnvironment({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "herdr-pipe" }, "win32"),
    ).toStrictEqual({
      active: true,
      endpoint: String.raw`\\.\pipe\herdr-pipe`,
      caller: { workspace_id: null, tab_id: null, pane_id: null },
    });
  });

  test("registers zero tools and zero hooks outside Herdr", () => {
    const host = createFakeHost();
    registerHerdr(host.pi, {
      environment: resolveHerdrEnvironment({}),
      createTransport: createSocketTransport,
    });

    expect(host.tools.size).toBe(0);
    expect(host.handlers.size).toBe(0);
  });

  test("registers 24 herdr__* codemode tools with accurate annotations and close guidelines", () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);

    expect(host.tools.size).toBe(24);

    for (const tool of host.tools.values()) {
      expect(tool.name.startsWith("herdr__")).toBe(true);
      expect(tool.exposure).toBe("codemode");
      expect(tool.namespace.name).toBe("herdr");
    }

    expect(host.tools.get("herdr__snapshot")?.annotations.readOnlyHint).toBe(true);
    expect(host.tools.get("herdr__pane_close")?.annotations.destructiveHint).toBe(true);
    expect(host.tools.get("herdr__tab_close")?.annotations.destructiveHint).toBe(true);
    expect(host.tools.get("herdr__workspace_close")?.annotations.destructiveHint).toBe(true);
    expect(host.tools.get("herdr__pane_close")?.promptGuidelines).toHaveLength(1);
    expect(host.tools.get("herdr__tab_close")?.promptGuidelines).toHaveLength(1);
    expect(host.tools.get("herdr__workspace_close")?.promptGuidelines).toHaveLength(1);
    expect(host.tools.get("herdr__pane_run")?.annotations.destructiveHint).toBe(true);
    expect(host.tools.get("herdr__pane_run")?.annotations.openWorldHint).toBe(true);
    expect(host.tools.get("herdr__pane_focus")?.annotations.idempotentHint).toBe(true);

    host.emit("session_start");
    expect(host.active()).toStrictEqual(["read", "bash", "codemode"]);
  });

  test("activates codemode under --no-builtin-tools, skips when absent or in codemode-only mode", () => {
    const noBuiltins = createFakeHost({ active: [] });
    registerWithSocket(noBuiltins, server.socketPath);
    noBuiltins.emit("session_start");
    expect(noBuiltins.active()).toStrictEqual(["codemode"]);

    const noCodemode = createFakeHost({ active: [], all: [] });
    registerWithSocket(noCodemode, server.socketPath);
    noCodemode.emit("session_start");
    expect(noCodemode.active()).toStrictEqual([]);

    const onlyMode = createFakeHost({ codemodeMode: "only" });
    registerWithSocket(onlyMode, server.socketPath);
    onlyMode.emit("session_start");
    expect(onlyMode.active()).toStrictEqual(["read", "bash"]);

    const otherMode = createFakeHost({ codemodeMode: "on" });
    registerWithSocket(otherMode, server.socketPath);
    otherMode.emit("session_start");
    expect(otherMode.active()).toStrictEqual(["read", "bash", "codemode"]);
  });

  test("executes all 24 tools over the Unix socket with valid structuredContent and safe defaults", async () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);
    const execCtx = { cwd: "/work/repo" };

    const closeGroup = { workspace_id: "w3", close_group: true };
    const command = { pane_id: "w1:p2", command: "npm test" };
    const sendText = { pane_id: "w1:p2", text: "echo hi" };
    const paneKeys = { pane_id: "w1:p2", keys: ["ctrl+c"] };
    const agentKeys = { target: "reviewer", keys: ["esc"] };

    const { workspace_id, tab_id, pane_id } = SAMPLE_PANE;
    const caller = { structuredContent: { caller: { workspace_id, tab_id, pane_id } } };
    const substring = SAMPLE_READ.text.trimEnd();
    const regex = "passed$";

    const calls: ReadonlyArray<readonly [string, Schema.JsonObject, string, Schema.JsonObject?]> = [
      ["herdr__snapshot", {}, "session.snapshot", caller],
      ["herdr__workspace_create", { label: "feature" }, "workspace.create"],
      [
        "herdr__workspace_close",
        { workspace_id: "w2" },
        "workspace.close",
        ack("Closed workspace w2"),
      ],
      ["herdr__workspace_close", closeGroup, "workspace.close", ack("Closed workspace w3")],
      ["herdr__tab_create", { label: "tests" }, "tab.create"],
      ["herdr__tab_close", { tab_id: "w1:t2" }, "tab.close", ack("Closed tab w1:t2")],
      ["herdr__pane_list", {}, "pane.list"],
      ["herdr__pane_layout", {}, "pane.layout"],
      ["herdr__pane_split", { direction: "right" }, "pane.split"],
      ["herdr__pane_run", command, "pane.send_input", ack("Queued command in w1:p2")],
      ["herdr__pane_send_text", sendText, "pane.send_text", ack("Sent text to w1:p2")],
      ["herdr__pane_send_keys", paneKeys, "pane.send_keys", ack("Sent keys to w1:p2")],
      ["herdr__pane_read", { pane_id: "w1:p2", lines: 50 }, "pane.read"],
      [
        "herdr__pane_wait_output",
        { pane_id: "w1:p2", match: substring, timeout_ms: 5000 },
        "pane.wait_for_output",
      ],
      [
        "herdr__pane_wait_output",
        { pane_id: "w1:p2", regex, timeout_ms: 5000 },
        "pane.wait_for_output",
      ],
      ["herdr__pane_focus", { pane_id: "w1:p2" }, "pane.focus"],
      ["herdr__pane_rename", { pane_id: "w1:p2", label: "build" }, "pane.rename"],
      ["herdr__pane_close", { pane_id: "w1:p2" }, "pane.close", ack("Closed pane w1:p2")],
      ["herdr__agent_list", {}, "agent.list"],
      ["herdr__agent_get", { target: "reviewer" }, "agent.get"],
      [
        "herdr__agent_start",
        { name: "reviewer", kind: "codex", pane_id: "w1:p2", args: ["--full-auto"] },
        "agent.start",
      ],
      [
        "herdr__agent_prompt",
        { target: "reviewer", text: "Review diff", wait: true, timeout_ms: 10_000 },
        "agent.prompt",
      ],
      [
        "herdr__agent_prompt",
        { target: "reviewer", text: "Ping", until: ["idle"] },
        "agent.prompt",
      ],
      ["herdr__agent_prompt", { target: "reviewer", text: "Fire and forget" }, "agent.prompt"],
      ["herdr__agent_wait", { target: "reviewer", timeout_ms: 5000 }, "agent.wait"],
      ["herdr__agent_wait", { target: "reviewer", until: ["blocked"] }, "agent.wait"],
      ["herdr__agent_read", { target: "reviewer", format: "ansi" }, "agent.read"],
      ["herdr__agent_send_keys", agentKeys, "agent.send_keys", ack("Sent keys to agent reviewer")],
      ["herdr__agent_focus", { target: "reviewer" }, "agent.focus"],
    ];

    for (const [
      toolName,
      params,
      expectedMethod,
      expected = { content: [{ type: "text" }] },
    ] of calls) {
      const tool = requireTool(host.tools, toolName);
      const result = await tool.execute("tc", params, undefined, undefined, execCtx);
      expect(result.content[0]?.text.length).toBeGreaterThan(0);
      expect(result).toMatchObject(expected);
      expect(Value.Check(tool.outputSchema, result.structuredContent)).toBe(true);
      expect(server.requests.at(-1)?.method).toBe(expectedMethod);
      expect(server.requests.at(-1)?.params).toMatchObject(targetOf(params));
    }

    expect(
      server.requests
        .filter(({ method }) => method === "workspace.close")
        .map(({ params }) => params),
    ).toStrictEqual([
      { workspace_id: "w2", close_group: false },
      { workspace_id: "w3", close_group: true },
    ]);

    const splitRequest = server.requests.find((request) => request.method === "pane.split");
    expect(splitRequest?.params).toStrictEqual({
      direction: "right",
      target_pane_id: "w1:p1",
      workspace_id: null,
      cwd: "/work/repo",
      focus: false,
      ratio: null,
    });

    const runRequest = server.requests.find((request) => request.method === "pane.send_input");
    expect(runRequest?.params).toStrictEqual({
      pane_id: command.pane_id,
      text: command.command,
      keys: ["enter"],
    });

    expect(server.requests.find(({ method }) => method === "pane.send_text")?.params).toStrictEqual(
      sendText,
    );
    expect(
      server.requests
        .filter(({ method }) => method === "pane.wait_for_output")
        .map(({ params }) => params.match),
    ).toStrictEqual([
      { type: "substring", value: substring },
      { type: "regex", value: regex },
    ]);

    const ansiReadRequest = server.requests.find((request) => request.method === "agent.read");
    expect(ansiReadRequest?.params).toStrictEqual({
      target: "reviewer",
      source: "recent_unwrapped",
      lines: null,
      format: "ansi",
      strip_ansi: false,
    });
  });

  test("sends every optional parameter it is given instead of the default", async () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);
    const place = { cwd: "/elsewhere", label: "build", focus: true };
    const read = { source: "visible", lines: 7, format: "ansi", strip_ansi: true };
    const split = {
      direction: "down",
      workspace_id: "w2",
      cwd: "/elsewhere",
      focus: true,
      ratio: 0.3,
    };
    const output = {
      pane_id: "w2:p3",
      source: "visible",
      lines: 7,
      strip_ansi: false,
      timeout_ms: 5000,
    };
    const start = {
      name: "helper",
      kind: "claude",
      pane_id: "w2:p3",
      args: ["-c"],
      timeout_ms: 4000,
    };
    const settled = { timeout_ms: 6000, until: ["blocked"] };
    const calls: ReadonlyArray<readonly [string, Schema.JsonObject, Schema.JsonObject?]> = [
      ["workspace_create", place],
      ["tab_create", { workspace_id: "w2", ...place }],
      ["pane_list", { workspace_id: "w2" }],
      ["pane_layout", { pane_id: "w2:p3" }],
      ["pane_split", { ...split, pane_id: "w2:p3" }, { ...split, target_pane_id: "w2:p3" }],
      ["pane_send_keys", { pane_id: "w2:p3", keys: ["ctrl+c", "enter"] }],
      ["pane_read", { pane_id: "w2:p3", ...read }],
      [
        "pane_wait_output",
        { ...output, match: "done" },
        { ...output, match: { type: "substring", value: "done" } },
      ],
      ["pane_rename", { pane_id: "w2:p3", label: "build" }],
      ["agent_start", start],
      [
        "agent_prompt",
        { target: "helper", text: "Review", ...settled },
        { target: "helper", text: "Review", wait: settled },
      ],
      [
        "agent_prompt",
        { target: "helper", text: "Review", wait: true },
        { target: "helper", text: "Review", wait: { timeout_ms: null } },
      ],
      ["agent_wait", { target: "helper", timeout_ms: 6000 }],
      ["agent_wait", { target: "helper", ...settled }],
      ["agent_read", { target: "helper", ...read }],
      ["agent_send_keys", { target: "helper", keys: ["esc", "enter"] }],
    ];

    for (const [name, given] of calls) {
      const tool = requireTool(host.tools, `herdr__${name}`);
      await tool.execute("tc", given, undefined, undefined, { cwd: "/work/repo" });
    }

    expect(server.requests.map(({ params }) => params)).toStrictEqual(
      calls.map(([, given, sent = given]) => sent),
    );
  });

  test("truncates pane text at 50 KiB while keeping structuredContent up to 512 KiB and capping larger reads", async () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);
    const mediumText = Array.from(
      { length: 4000 },
      (_, index) => `line ${index} padding-bytes`,
    ).join("\n");

    const tool = requireTool(host.tools, "herdr__pane_read");
    const pane = { pane_id: SAMPLE_READ.pane_id };
    const read = async (text: string) => {
      server.setHandler(
        ({ id }) =>
          `${JSON.stringify({ id, result: { type: "pane_read", read: { ...SAMPLE_READ, text } } })}\n`,
      );
      const { content, structuredContent } = await tool.execute("tc", pane, undefined, undefined, {
        cwd: "/repo",
      });
      return { content, structuredContent, ...decodeReadEnvelope(structuredContent).read };
    };

    const medium = await read(mediumText);
    expect(medium.content[0]?.text).toContain("Output truncated to last");
    expect(medium).toMatchObject({ text: mediumText, truncated: false });

    const line = `${"界".repeat(21)}\n`;
    const boundaryText = `${line.repeat(CODEMODE_MAX_READ_BYTES / Buffer.byteLength(line)).trimEnd()}!`;
    expect(Buffer.byteLength(boundaryText, "utf8")).toBe(CODEMODE_MAX_READ_BYTES);
    await expect(read(boundaryText)).resolves.toMatchObject({
      text: boundaryText,
      truncated: false,
    });

    const capped = await read(`${mediumText}\n${boundaryText}`);
    expect(Buffer.byteLength(capped.text, "utf8")).toBe(CODEMODE_MAX_READ_BYTES);
    expect(capped.text.endsWith(boundaryText), "newest structured tail").toBe(true);
    expect(capped.structuredContent).toStrictEqual({
      read: { ...SAMPLE_READ, text: capped.text, truncated: true },
    });
  });

  test("rejects invalid wait_output arguments and surfaces RPC and protocol errors cleanly", async () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);
    const waitTool = requireTool(host.tools, "herdr__pane_wait_output");

    await expect(
      waitTool.execute("tc", { pane_id: "w1:p2" }, undefined, undefined, { cwd: "/repo" }),
    ).rejects.toThrow("Provide exactly one of match or regex");

    await expect(
      waitTool.execute("tc", { pane_id: "w1:p2", match: "a", regex: "b" }, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("Provide exactly one of match or regex");

    server.setHandler(
      (request) =>
        `${JSON.stringify({
          id: request.id,
          error: { code: "agent_blocked", message: "Waiting on approval" },
        })}\n`,
    );

    await expect(
      requireTool(host.tools, "herdr__agent_prompt").execute(
        "tc",
        { target: "reviewer", text: "hi" },
        undefined,
        undefined,
        { cwd: "/repo" },
      ),
    ).rejects.toThrow("Herdr agent.prompt failed [agent_blocked]: Waiting on approval");

    server.setHandler(() => "not-json\n");
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("invalid JSON response envelope");

    server.setHandler(() => `${JSON.stringify({ id: "wrong-id", result: { type: "ok" } })}\n`);
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("mismatched response id");

    server.setHandler((_request, socket) => {
      socket.end();

      return undefined;
    });
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("connection closed before a response line arrived");

    server.setHandler(
      (request) => `${JSON.stringify({ id: request.id, result: { type: "ok" } })}\n`,
    );
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("unexpected result");
  });

  test.each([
    ["without a signal", undefined],
    ["with its own signal", new AbortController().signal],
  ])("session shutdown cancels a running call %s", async (_case, signal) => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);
    server.setHandler(() => {
      host.emit("session_shutdown");

      return undefined;
    });
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, signal, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("was cancelled");
    expect(server.requests).toHaveLength(1);
  });

  test("handles abort signals and unreachable sockets cleanly", async () => {
    const host = createFakeHost();
    registerWithSocket(host, server.socketPath);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, aborted.signal, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("was cancelled");

    await expect(
      requireTool(host.tools, "herdr__workspace_close").execute(
        "tc",
        { workspace_id: "w2" },
        aborted.signal,
        undefined,
        { cwd: "/repo" },
      ),
    ).rejects.toThrow("was cancelled");
    expect(server.requests).toStrictEqual([]);

    const midFlight = new AbortController();
    server.setHandler(() => {
      midFlight.abort();

      return undefined;
    });
    await expect(
      requireTool(host.tools, "herdr__pane_list").execute("tc", {}, midFlight.signal, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("was cancelled");

    const missingHost = createFakeHost();
    registerWithSocket(missingHost, `${server.socketPath}.missing`);
    await expect(
      requireTool(missingHost.tools, "herdr__pane_list").execute("tc", {}, undefined, undefined, {
        cwd: "/repo",
      }),
    ).rejects.toThrow("Herdr socket error");
  });
});
