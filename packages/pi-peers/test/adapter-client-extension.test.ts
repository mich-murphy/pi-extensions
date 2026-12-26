import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTranscriptTools } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { sessionHandle } from "../adapter/handles.js";
import { createAdapterRuntime } from "../adapter/runtime.js";
import { AdapterSession } from "../adapter/session.js";
import { registerTools } from "../adapter/tools.js";
import type { ToolArguments, ToolValue } from "../adapter/tools.js";
import type { Reply, Request } from "../adapter/transport.js";
import type { PeersContext } from "../index.js";
import sessionCommunication from "../index.js";
import {
  authored,
  cleanups,
  discoveryReply,
  gateway,
  other,
  peer,
  runCleanups,
} from "./adapter-gateway-fixture.js";
import { toolRecorder } from "./adapter-tool-fixture.js";
import { extensionFixture } from "./extension-fixture.js";

type SessionHolder = { session?: AdapterSession };

function unroutedGateway(request: Request): Reply | undefined {
  if (request.op !== "send") {
    return toolGateway(request);
  }

  return {
    v: 2,
    op: "result",
    rid: request.rid,
    forOp: "send",
    outcome: { tag: "not_admitted", messageId: request.message.id, code: "no_route" },
  };
}

function toolGateway(request: Request): Reply | undefined {
  if (request.op === "send") {
    return {
      v: 2,
      op: "result",
      rid: request.rid,
      forOp: "send",
      outcome: {
        tag: "admitted",
        messageId: request.message.id,
        correlation: "none",
        durable: false,
      },
    };
  }

  return discoveryReply(request);
}

async function executeTool(
  fixture: ReturnType<typeof toolRecorder>,
  name: string,
  args: ToolArguments,
): Promise<ToolValue> {
  const result = await fixture.run(name, args);

  return result.details.value;
}

async function flaggedResult(
  fixture: ReturnType<typeof toolRecorder>,
  name: string,
  args: ToolArguments,
) {
  const result = await fixture.run(name, args);
  const { value } = result.details;

  return {
    isError: result.isError === true,
    value,
    note: "note" in value ? value.note : undefined,
  };
}

function restoreAgentDir(previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previous;
  }
}

function extensionHost(select: PeersContext["ui"]["select"] = async () => undefined) {
  const fixture = extensionFixture();
  const notifications: Array<string> = [];
  const statuses: Array<string | undefined> = [];

  const context: PeersContext = {
    mode: "rpc",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      getSessionId: () => peer.sessionId,
      getCwd: () => "/work/repo",
      getSessionName: () => undefined,
      getHeader: () => null,
    },
    isIdle: () => true,
    ui: {
      select,
      input: async () => undefined,
      notify: (text) => {
        notifications.push(text);
      },
      setStatus: (_key, text) => {
        statuses.push(text);
      },
    },
  };

  sessionCommunication(fixture.api);

  return {
    notifications,
    statuses,
    commands: fixture.commands,
    event: async <Name extends Parameters<typeof fixture.event>[0]>(
      name: Name,
      payload: Parameters<typeof fixture.event<Name>>[1],
    ) => fixture.event(name, payload, context),
    command: async (args: string, name = "peers") => fixture.command(name, args, context),
  };
}

async function offlinePeersSession(tools: Array<string>) {
  const fixture = await gateway(() => undefined);
  const directory = await mkdtemp(join(tmpdir(), "psc-sdk-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  cleanups.push(async () => {
    restoreAgentDir(previous);
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "pi-peers.json"), JSON.stringify(fixture.config));
  const authPath = join(directory, "auth.json");
  await writeFile(authPath, JSON.stringify({ faux: { type: "api_key", key: "faux" } }));
  const faux = fauxProvider({ provider: "faux" });
  const modelRuntime = await ModelRuntime.create({
    authPath,
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  settingsManager.setProjectTrusted(true);
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: [
      (pi) => {
        sessionCommunication(pi);
      },
    ],
  });
  await resourceLoader.reload();
  const manager = SessionManager.inMemory(directory);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: faux.getModel(),
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: manager,
    tools,
  });
  cleanups.push(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  const errors: Array<string> = [];
  initTheme();
  await session.bindExtensions({
    onError: ({ error }) => {
      errors.push(error);
    },
  });
  await expect.poll(() => fixture.requests[0]?.op).toBe("register");
  const registration = fixture.requests[0];
  assert(registration?.op === "register");

  const deliver = async (key: string) => {
    const rid = key.repeat(32);
    fixture.sendFrame({
      v: 2,
      op: "deliver",
      rid,
      from: other,
      to: { ...peer, sessionId: registration.sessionId, runtimeNonce: registration.runtimeNonce },
      scopeId: "team",
      budgetMs: 15_000,
      message: authored(rid),
    });
    await expect
      .poll(() => fixture.replies.find((reply) => reply.rid === rid)?.outcome)
      .toMatchObject({ tag: "admitted" });
  };
  const notices = () =>
    manager
      .getEntries()
      .filter((entry) => entry.type === "custom_message" && entry.customType === "peers-wake");

  return { session, faux, deliver, notices, errors };
}

const taskReport = "W7 completed the queue apart from the approved holds.";

function unavailableTakeReply() {
  return fauxAssistantMessage("I don’t have access to peers_take in this session.");
}

describe("public adapter transport and notice accounting", () => {
  afterEach(runCleanups);
  test("menu failures never quote a system error, which may hold a path or file content", async () => {
    const directory = await mkdtemp(join(tmpdir(), "psc-quote-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = directory;

    const host = extensionHost(async () => {
      throw new Error("EACCES: permission denied, open '/private/secret/pi-peers.json'");
    });

    cleanups.push(async () => {
      restoreAgentDir(previous);
      await rm(directory, { recursive: true, force: true });
    });
    await host.command("setup");
    expect(host.notifications).toStrictEqual([
      "The peers menu could not open. Run /peers doctor to check your files.",
    ]);
  });
  test("public extension registration is inert without config, reports failures, and disposes enabled lifecycle", async () => {
    const directory = await mkdtemp(join(tmpdir(), "psc-extension-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = directory;
    const host = extensionHost();
    cleanups.push(async () => {
      await host.event("session_shutdown", { type: "session_shutdown" });
      restoreAgentDir(previous);
      await rm(directory, { recursive: true, force: true });
    });
    await host.event("session_start", { type: "session_start" });
    expect(host.notifications).toStrictEqual([]);
    expect([...host.commands.keys()]).toStrictEqual(["peers"]);
    expect(host.commands.get("peers")?.getArgumentCompletions?.("re")).toStrictEqual([
      { value: "reconnect", label: "reconnect", description: "Retry connecting this Pi" },
      { value: "reset", label: "reset", description: "Disable peers for this agent directory" },
    ]);
    await host.command("status");
    expect(host.notifications.at(-1)).toContain("not enabled");
    const legacyStatus = host.notifications.at(-1);
    await host.command("status", "peers");
    expect(host.notifications.at(-1)).toBe(legacyStatus);
    await host.command("doctor", "peers");
    expect(host.notifications.at(-1)).toContain(directory);
    expect(host.notifications.at(-1)).toContain(
      "pi-peers.json is missing on disk; new sessions will not connect",
    );
    await host.command("setup", "peers");
    expect(host.notifications.at(-1)).toContain("Cancelled");
    await host.command("status extra", "peers");
    expect(host.notifications.at(-1)).toContain("Usage: /peers");
    await host.command("invalid");
    expect(host.notifications.at(-1)).toContain("Usage:");
    await host.command("reconnect");
    await host.event("message_end", { type: "message_end", message: { role: "custom" } });
    await host.event("agent_before_settle", {
      type: "agent_before_settle",
      entries: [],
      outcome: "completed",
    });
    await host.event("agent_settled", { type: "agent_settled", aborted: false });
    await host.event("session_compact", { type: "session_compact" });
    await host.event("session_compact_failed", { type: "session_compact_failed", aborted: true });
    await host.event("session_shutdown", { type: "session_shutdown" });
    await writeFile(join(directory, "pi-peers.json"), "invalid");
    await host.event("session_start", { type: "session_start" });
    expect(host.statuses.at(-1)).toBe("peers ✕ setup failed");
    await host.command("doctor", "peers");
    expect(host.notifications.at(-1)).toContain("invalid JSON");
    expect(host.notifications.at(-1)).toContain(directory);
    await host.command("status");
    expect(host.notifications.at(-1)).toContain("configuration or startup failed");
    await writeFile(
      join(directory, "pi-peers.json"),
      JSON.stringify({
        machineId: "alpha",
        socketPath: join(directory, "down"),
        scopeIds: ["team"],
        label: "Pi",
        policies: [],
      }),
    );
    await host.event("session_start", { type: "session_start" });
    await host.command("doctor", "peers");
    expect(host.notifications.at(-1)).toContain("Configuration: valid");
    expect(host.notifications.at(-1)).toContain("absent or inaccessible");
    expect(host.notifications.at(-1)).not.toContain("connected ·");
    await host.event("session_shutdown", { type: "session_shutdown" });
    const fixture = await gateway(discoveryReply);
    await writeFile(join(directory, "pi-peers.json"), JSON.stringify(fixture.config));
    await host.event("session_start", { type: "session_start" });
    await expect.poll(() => fixture.requests.length).toBe(1);
    await host.command("reconnect", "peers");
    expect(host.notifications.at(-1)).toContain("Connected as");
    await rm(join(directory, "pi-peers.json"));
    await host.command("doctor", "peers");
    expect(host.notifications.at(-1)).toContain("missing on disk");
    expect(host.notifications.at(-1)).toContain("This session may still be connected");
    expect(host.notifications.at(-1)).toContain("Connected as");
    expect(host.notifications.at(-1)).not.toContain("participation is off");
    expect(host.statuses.at(-1)).toBe("peers ✓");
    await host.event("message_end", { type: "message_end", message: { role: "custom" } });
    await host.event("agent_before_settle", {
      type: "agent_before_settle",
      entries: [],
      outcome: "completed",
    });
    await host.event("agent_settled", { type: "agent_settled", aborted: false });
    await host.event("session_compact", { type: "session_compact" });
    await host.event("session_compact_failed", { type: "session_compact_failed", aborted: true });
    await host.event("session_shutdown", { type: "session_shutdown", reason: "reload" });
    expect(host.statuses.at(-1)).toBeUndefined();
    await host.event("session_shutdown", { type: "session_shutdown" });
    const before = host.notifications.length;
    await host.command("status");
    expect(host.notifications).toHaveLength(before);
    await host.event("session_start", { type: "session_start" });
    await host.command("status");
    expect(host.notifications).toHaveLength(before + 1);
    expect(host.notifications.at(-1)).toContain("Peers is unavailable in this session");
    expect(host.notifications.at(-1)).not.toContain("Remote config snapshot");
    expect(host.notifications.at(-1)).not.toContain("Connected as");
  });
  test("an unscoped list without a connection or managed launcher is unavailable without writing to the socket", async () => {
    const fixture = await gateway(toolGateway);
    const session = new AdapterSession(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => undefined,
      () => undefined,
    );
    const tools = toolRecorder();
    registerTools(tools, () => session);
    const note =
      "Peers is not connected, or that scope is not available to this session. Ask the user to run `/peers status`.";

    try {
      expect(session.client.status()).toMatchObject({ connected: false, scopes: [] });
      await expect(tools.run("peers_list", {})).resolves.toMatchObject({
        isError: true,
        content: [{ text: note }],
        details: { value: { tag: "error", code: "unavailable", note } },
        structuredContent: { ok: false, code: "unavailable", note },
      });
      expect(fixture.connections()).toBe(0);
      expect(fixture.requests).toHaveLength(0);
    } finally {
      session.close();
    }
  });
  test("public tools share the scoped runtime", async () => {
    const fixture = await gateway(toolGateway);
    const current: SessionHolder = {};
    const tools = toolRecorder();
    registerTools(tools, () => current.session);
    await expect(executeTool(tools, "peers_take", {})).resolves.toMatchObject({
      tag: "error",
      code: "unavailable",
    });

    const owned = await createAdapterRuntime(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
    );

    cleanups.push(async () => {
      await owned.dispose();
    });
    current.session = owned.session;
    await expect.poll(() => owned.session.client.status().connected).toBe(true);
    const listed = await executeTool(tools, "peers_list", {});
    expect(listed).toMatchObject({ peers: [{ peer: other, self: false, restarted: false }] });
    const handle = sessionHandle(other.machineId, other.sessionId);
    expect(listed).toMatchObject({ peers: [{ handle }] });
    await expect(
      executeTool(tools, "peers_send", { to: handle, kind: "request", content: "request" }),
    ).resolves.toMatchObject({ to: handle, outcome: { tag: "admitted" } });
    await expect(
      executeTool(tools, "peers_send", { to: "s-0000", kind: "update", content: "lost" }),
    ).resolves.toMatchObject({
      tag: "error",
      code: "invalid_input",
      note: "Unknown handle; call peers_list.",
    });
    await expect(executeTool(tools, "peers_take", {})).resolves.toMatchObject({ messages: [] });
    await expect(
      executeTool(tools, "peers_send", {
        to: handle,
        kind: "request",
        content: "x",
        unexpected: 1,
      }),
    ).resolves.toMatchObject({
      tag: "error",
      code: "invalid_input",
      note: "The arguments were rejected before anything was sent. Check them.",
    });
  });
  test("a tool call on a closed client reports a cancelled request", async () => {
    const fixture = await gateway(toolGateway);
    const tools = toolRecorder();

    const owned = await createAdapterRuntime(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
    );

    cleanups.push(async () => {
      await owned.dispose();
    });
    registerTools(tools, () => owned.session);
    owned.session.client.close();
    await expect(executeTool(tools, "peers_take", {})).resolves.toStrictEqual({
      tag: "error",
      code: "cancelled",
      note: "The request was cancelled.",
    });
  });
  test("a send the gateway could not route is flagged as an error and says resending cannot duplicate it", async () => {
    const fixture = await gateway(unroutedGateway);
    const tools = toolRecorder();

    const owned = await createAdapterRuntime(
      fixture.config,
      peer,
      { sendMessage: () => undefined, getActiveTools: () => ["peers_take"] },
      () => ({ isIdle: () => true, ui: { setStatus: () => undefined } }),
    );

    cleanups.push(async () => {
      await owned.dispose();
    });
    registerTools(tools, () => owned.session);
    await expect.poll(() => owned.session.client.status().connected).toBe(true);
    await executeTool(tools, "peers_list", {});

    const result = await flaggedResult(tools, "peers_send", {
      to: sessionHandle(other.machineId, other.sessionId),
      kind: "request",
      content: "hi",
    });

    expect(result).toMatchObject({
      isError: true,
      value: { outcome: { tag: "not_admitted", code: "no_route" } },
    });
    expect(result.note).toMatch(/^Not delivered\. .*Call peers_list.*cannot duplicate it\.$/u);
  });
});

describe("Peers wake eligibility in a real Pi SDK session (offline)", () => {
  afterEach(runCleanups);

  test("a restricted child keeps its task result when mail arrives during the final answer and while idle", async () => {
    const { session, faux, deliver, notices, errors } = await offlinePeersSession([
      "read",
      "bash",
      "edit",
      "write",
      "grep",
      "find",
      "ls",
    ]);
    faux.setResponses([
      async (context) => {
        expect(
          resolveTranscriptTools(context.messages, "none").requestTools.map((tool) => tool.name),
        ).toStrictEqual(["read", "bash", "edit", "write", "grep", "find", "ls"]);
        await deliver("a");

        return fauxAssistantMessage(taskReport);
      },
      unavailableTakeReply,
      unavailableTakeReply,
    ]);
    await session.prompt("Complete W7 and report the outcome.");
    expect(session.getLastAssistantText()).toBe(taskReport);
    expect(session.isIdle).toBe(true);
    await deliver("b");
    await session.waitForIdle();
    expect(notices()).toHaveLength(0);
    expect(faux.state.callCount).toBe(1);
    expect(session.getLastAssistantText()).toBe(taskReport);
    expect(errors).toStrictEqual([]);
  });
});
