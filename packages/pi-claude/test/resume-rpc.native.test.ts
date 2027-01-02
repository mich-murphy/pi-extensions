import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import type { JsonObject } from "effect/Schema";
import { describe, expect, test } from "vitest";

const task = "Keep this synthetic task in context";
const marker = "Resumed after the usage limit reset at @60000";
const coreDelay = 321;
const planError = "Claude usage or billing limit reached; `/claude usage` shows your limits.";

const fixture = `
import process from "node:process";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { registerClaudeResume } from "../packages/pi-claude/resume.ts";
import { scriptedTurn } from "../test-support/scripted-turn.ts";

export default function fixture(pi) {
  let abortCase = false;
  let failures = 1;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let clock = 0;
  let count = 0;
  let release;
  let core;
  const systemTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== ${String(coreDelay)}) return systemTimeout(callback, delay, ...args);
    core = () => callback(...args);
    process.send({ type: "core_clock_armed" });
    return undefined;
  };
  const timers = new Set();
  const after = (ms, fire) => {
    const timer = { at: clock + ms, fire };
    timers.add(timer);
    return () => timers.delete(timer);
  };
  const resume = registerClaudeResume(pi, {
    now: () => clock,
    random: () => 0,
    formatTime: (time) => "@" + time,
    after,
    writeStderr: (text) => process.stderr.write(text + "\\n"),
  });
  pi.on("agent_before_settle", async (event) => {
    if (!abortCase) return;
    await new Promise((resolveBoundary) => {
      release = resolveBoundary;
      process.send({ type: "boundary_held", entries: event.entries, timers: timers.size });
    });
  });
  const control = ({ id, action, to }) => {
    if (action === "failures") failures = to;
    if (action === "hold-settlement") abortCase = true;
    if (action === "core") {
      const resume = core;
      core = undefined;
      resume();
    }
    if (action === "release") release();
    if (action === "advance") {
      for (;;) {
        const next = [...timers].filter((timer) => timer.at <= to).sort((a,b) => a.at - b.at)[0];
        if (!next) break;
        clock = next.at;
        timers.delete(next);
        next.fire();
      }
      clock = to;
    }
    process.send({ type: "probe", id, requests: count, timers: timers.size, clock });
  };
  process.on("message", control);
  pi.on("session_shutdown", () => {
    process.off("message", control);
    globalThis.setTimeout = systemTimeout;
  });
  pi.registerProvider("offline-retry", {
    api: "offline-retry", baseUrl: "offline://synthetic", apiKey: "test-only",
    models: [{ id: "fixture", name: "Synthetic", reasoning: false, input: ["text"], cost, contextWindow: 200000, maxTokens: 1024 }],
    streamSimple: (model, context) => {
      const publishReset = resume.beginInvocation(model);
      count += 1;
      process.send({ type: "request", index: count, messages: context.messages });
      if (count > failures) return scriptedTurn(model, [], "Recovered offline");
      const limit = count === failures;
      const stream = createAssistantMessageEventStream();
      const error = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        timestamp: clock, content: [{ type: "text", text: "FAILED_OFFLINE_ATTEMPT" }],
        stopReason: "error", errorMessage: limit ? ${JSON.stringify(planError)} : "Connection error.",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost },
      };
      queueMicrotask(() => {
        if (limit) publishReset(1, error);
        stream.push({ type: "start", partial: { ...error, content: [], stopReason: "pending" } });
        stream.push({ type: "error", reason: "error", error });
        stream.end(error);
      });
      return stream;
    },
  });
}
`;

type Row = typeof JsonObject.Type;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function row(value: unknown): Row {
  if (!isRow(value)) {
    throw new TypeError("Expected a JSON object from Pi");
  }
  return value;
}

function list(value: unknown): ReadonlyArray<Row> {
  if (!Array.isArray(value) || !value.every((entry: unknown) => isRow(entry))) {
    throw new TypeError("Expected an entry list from Pi");
  }
  return value;
}

function start() {
  const dir = mkdtempSync(resolvePath(".claude-resume-rpc-"));
  const agent = join(dir, "agent");
  mkdirSync(agent);
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      retry: { enabled: false, maxRetries: 1, baseDelayMs: coreDelay },
      compaction: { enabled: false },
    }),
  );
  const extension = join(dir, "fixture.mjs");
  writeFileSync(extension, fixture);
  const child = spawn(
    process.execPath,
    [
      "--permission",
      `--allow-fs-read=${resolvePath()}`,
      `--allow-fs-write=${dir}`,
      resolvePath("node_modules/.bin/pi"),
      "--mode",
      "rpc",
      "--offline",
      "--no-session",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-tools",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--no-approve",
      "--provider",
      "offline-retry",
      "--model",
      "fixture",
      "-e",
      extension,
    ],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PI_CODING_AGENT_DIR: agent,
        XDG_CONFIG_HOME: dir,
        XDG_CACHE_HOME: dir,
        TZ: "UTC",
        PATH: "",
      },
      stdio: ["pipe", "pipe", "pipe", "ipc"],
    },
  );
  const { stdin, stdout, stderr: errorStream } = child;
  if (stdin === null || stdout === null || errorStream === null) {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
    throw new Error("RPC fixture needs stdin, stdout and stderr pipes");
  }
  const rpc: Array<Row> = [];
  const probes: Array<Row> = [];
  const update = new EventEmitter();
  const malformed: Array<string> = [];
  let tail = "";
  let stderr = "";
  let sequence = 0;
  let stopped = false;
  child.once("close", () => {
    stopped = true;
    update.emit("change");
  });
  child.on("error", (error) => {
    stderr += error.message;
    update.emit("change");
  });
  stdin.on("error", (error) => {
    stderr += error.message;
  });
  errorStream.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  stdout.setEncoding("utf8").on("data", (text: string) => {
    const lines = (tail + text).split("\n");
    tail = lines.pop() ?? "";
    for (const line of lines) {
      try {
        const event = row(JSON.parse(line));
        if (typeof event.type !== "string") {
          throw new TypeError("RPC row has no type");
        }
        rpc.push(event);
      } catch {
        malformed.push(line);
      }
    }
    update.emit("change");
  });
  child.on("message", (message) => {
    probes.push(row(message));
    update.emit("change");
  });

  async function waitFor(
    rows: Array<Row>,
    predicate: (value: Row) => boolean,
    description: string,
  ) {
    const signal = AbortSignal.timeout(2500);
    for (;;) {
      const match = rows.find((event) => predicate(event));
      if (match !== undefined) {
        return match;
      }
      if (stopped || malformed.length > 0) {
        break;
      }
      try {
        await once(update, "change", { signal });
      } catch {
        break;
      }
    }
    throw new Error(
      `Pi did not reach ${description}; RPC types: ${rpc.map(({ type }) => JSON.stringify(type)).join(", ")}; stderr: ${stderr}; malformed lines: ${String(malformed.length)}`,
    );
  }

  const command = async (type: string, data: Row = {}) => {
    const id = `rpc-${String(++sequence)}`;
    stdin.write(`${JSON.stringify({ type, id, ...data })}\n`);
    return waitFor(
      rpc,
      (event) => event.type === "response" && event.id === id,
      `${type} response`,
    );
  };
  const probe = async (action: string, to?: number) => {
    const id = `probe-${String(++sequence)}`;
    child.send({ id, action, to });
    return waitFor(
      probes,
      (event) => event.type === "probe" && event.id === id,
      `${action} clock acknowledgement`,
    );
  };
  const settled = () => rpc.filter(({ type }) => type === "agent_settled");
  return {
    rpc,
    command,
    probe,
    settled,
    requests: () => probes.filter(({ type }) => type === "request"),
    boundary: async () =>
      waitFor(
        probes,
        ({ type }) => type === "boundary_held",
        "held settlement boundary after Claude resume",
      ),
    coreArmed: async () =>
      waitFor(probes, ({ type }) => type === "core_clock_armed", "core retry clock"),
    coreStarted: async () =>
      waitFor(rpc, ({ type }) => type === "auto_retry_start", "core retry start on RPC stdout"),
    settle: async (count: number) =>
      waitFor(rpc, () => settled().length >= count, `settlement ${String(count)}`),
    diagnostics: () => ({
      malformed,
      tail,
      errors: rpc.filter(({ type }) => type === "extension_error"),
    }),
    stop: async () => {
      try {
        if (!stopped) {
          const exiting = once(child, "close", { signal: AbortSignal.timeout(2500) });
          child.kill("SIGKILL");
          await exiting.catch((error: unknown) => {
            throw new Error("Pi did not close after stopping the test child", { cause: error });
          });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

async function entries(host: ReturnType<typeof start>) {
  const response = await host.command("get_entries");
  expect(response.success).toBe(true);
  return list(row(response.data).entries);
}

function markers(history: ReadonlyArray<Row>) {
  return history.filter(
    ({ type, customType }) => type === "custom_message" && customType === "claude-resume",
  );
}

function phases(rpc: Array<Row>) {
  return rpc.flatMap(({ type, method, message }) => {
    const warning =
      type === "extension_ui_request" &&
      method === "notify" &&
      typeof message === "string" &&
      message.startsWith("Usage limit reached.");
    return type === "auto_retry_start" || type === "auto_retry_end" || warning ? [type] : [];
  });
}

function warnings(rpc: ReadonlyArray<Row>) {
  return rpc.filter(({ method, notifyType }) => method === "notify" && notifyType === "warning");
}

function coreRetryOutcomes(rpc: ReadonlyArray<Row>) {
  return rpc.flatMap(({ type, success }) => (type === "auto_retry_end" ? [success] : []));
}

function edits(history: ReadonlyArray<Row>) {
  return history.flatMap(({ type, targetId, replacement }) =>
    type === "context_edit" ? [{ type, targetId, replacement }] : [],
  );
}

function failedEntries(history: ReadonlyArray<Row>) {
  return history.filter(
    ({ type, message }) => type === "message" && row(message).stopReason === "error",
  );
}

async function driveCoreRetry(host: ReturnType<typeof start>, rpcOffset: number) {
  await host.coreArmed();
  await host.coreStarted();
  await expect(host.probe("snapshot")).resolves.toMatchObject({ timers: 0, requests: 1 });
  expect(phases(host.rpc.slice(rpcOffset))).toStrictEqual(["auto_retry_start"]);
  await host.probe("core");
}

type Host = ReturnType<typeof start>;

type Recovery = {
  readonly failed: number;
  readonly total: number;
  readonly expectedPhases: ReadonlyArray<string>;
  readonly coreOutcomes: ReadonlyArray<boolean>;
  readonly driveCore: (host: Host, rpcOffset: number) => Promise<void>;
};

async function assertRecovery(
  host: Host,
  { failed, total, expectedPhases, coreOutcomes, driveCore }: Recovery,
) {
  const { length: rpcOffset } = host.rpc;
  const { length: settledOffset } = host.settled();
  const { length: requestOffset } = host.requests();
  await expect(host.probe("failures", failed)).resolves.toMatchObject({
    timers: 0,
    requests: 0,
    clock: 0,
  });
  const initial = await host.command("get_state");
  expect(initial.success).toBe(true);
  const { sessionId } = row(initial.data);
  expect(typeof sessionId).toBe("string");
  const initialHistory = await entries(host);
  expect(
    initialHistory.every(({ type }) => type === "model_change" || type === "thinking_level_change"),
  ).toBe(true);
  await expect(host.command("prompt", { message: task })).resolves.toMatchObject({
    success: true,
    command: "prompt",
  });
  await driveCore(host, rpcOffset);
  await host.settle(settledOffset + 1);
  expect(host.settled().slice(settledOffset)).toStrictEqual([
    { type: "agent_settled", aborted: false },
  ]);
  expect(phases(host.rpc.slice(rpcOffset))).toStrictEqual(expectedPhases);
  expect(warnings(host.rpc.slice(rpcOffset))).toMatchObject([
    {
      type: "extension_ui_request",
      method: "notify",
      notifyType: "warning",
      message: "Usage limit reached. Resume planned for @60000; `/claude resume off` cancels.",
    },
  ]);
  expect(coreRetryOutcomes(host.rpc.slice(rpcOffset))).toStrictEqual(coreOutcomes);
  const beforeRetry = await entries(host);
  expect(markers(beforeRetry)).toStrictEqual([]);
  const failedMessages = failedEntries(beforeRetry).map(({ message }) => {
    const { content, errorMessage } = row(message);
    return { content, errorMessage };
  });
  expect(failedMessages).toStrictEqual(
    Array.from({ length: failed }, (_, i) => ({
      content: [{ type: "text", text: "FAILED_OFFLINE_ATTEMPT" }],
      errorMessage: i === failed - 1 ? planError : "Connection error.",
    })),
  );
  await expect(host.command("get_tree")).resolves.toMatchObject({ success: true });
  await expect(host.probe("snapshot")).resolves.toMatchObject({
    timers: 1,
    requests: failed,
  });
  await expect(host.probe("advance", 59_999)).resolves.toMatchObject({
    timers: 1,
    requests: failed,
  });
  await host.probe("advance", 60_000);
  await host.settle(settledOffset + 2);
  const final = await host.command("get_state");
  expect(final.success).toBe(true);
  expect(row(final.data).sessionId).toBe(sessionId);
  expect(host.rpc.findLast(({ type }) => type === "message_end")).toMatchObject({
    message: {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Recovered offline" }],
    },
  });
  expect(
    markers(await entries(host)).map(({ type, customType, content }) => ({
      type,
      customType,
      content,
    })),
  ).toStrictEqual([{ type: "custom_message", customType: "claude-resume", content: marker }]);
  await expect(host.probe("advance", 660_000)).resolves.toMatchObject({
    timers: 0,
    requests: total,
  });
  expect(host.settled().slice(settledOffset)).toStrictEqual([
    { type: "agent_settled", aborted: false },
    { type: "agent_settled", aborted: false },
  ]);
  const requests = host.requests().slice(requestOffset);
  expect(requests).toHaveLength(total);
  const first = requests[0]?.messages;
  expect(list(first).find(({ role }) => role === "user")).toMatchObject({
    role: "user",
    content: [{ type: "text", text: task }],
  });
  expect(requests.at(-1)?.messages).toStrictEqual(first);
  expect(JSON.stringify(first)).not.toContain("FAILED_OFFLINE_ATTEMPT");
  expect(JSON.stringify(first)).not.toContain(marker);
  expect(host.diagnostics()).toStrictEqual({ malformed: [], tail: "", errors: [] });
  return sessionId;
}

async function assertAbortKeepsOmission(host: Host) {
  const settledOffset = host.settled().length;
  const requestOffset = host.requests().length;
  await expect(host.probe("hold-settlement")).resolves.toMatchObject({
    timers: 0,
    requests: 0,
    clock: 0,
  });
  await expect(host.command("prompt", { message: task })).resolves.toMatchObject({
    success: true,
  });
  const boundary = await host.boundary();
  expect(boundary.timers).toBe(1);
  const [draft] = list(boundary.entries);
  expect(typeof draft?.targetId).toBe("string");
  expect(boundary.entries).toStrictEqual([
    { type: "context_edit", targetId: draft?.targetId, replacement: null },
  ]);
  expect(host.settled().slice(settledOffset)).toStrictEqual([]);
  const abort = host.command("abort");
  void abort.catch(() => undefined);
  await expect(host.command("get_state")).resolves.toMatchObject({
    success: true,
    data: { isStreaming: true },
  });
  await expect(host.probe("advance", 60_000)).resolves.toMatchObject({
    timers: 1,
    requests: 1,
  });
  await host.probe("release");
  await expect(abort).resolves.toMatchObject({ success: true, command: "abort" });
  await host.settle(settledOffset + 1);
  expect(host.settled().slice(settledOffset)).toStrictEqual([
    { type: "agent_settled", aborted: true },
  ]);
  await expect(host.probe("snapshot")).resolves.toMatchObject({ timers: 0, requests: 1 });
  await expect(host.probe("advance", 660_000)).resolves.toMatchObject({
    timers: 0,
    requests: 1,
  });
  const history = await entries(host);
  const [failure] = failedEntries(history);
  expect(failure?.id).toBe(draft?.targetId);
  expect(edits(history)).toStrictEqual([
    { type: "context_edit", targetId: failure?.id, replacement: null },
  ]);
  expect(markers(history)).toStrictEqual([]);
  expect(host.requests().slice(requestOffset)).toHaveLength(1);
  expect(host.diagnostics()).toStrictEqual({ malformed: [], tail: "", errors: [] });
}

async function replaceSession(host: Host, coreRetry: boolean) {
  await expect(host.command("new_session")).resolves.toMatchObject({
    success: true,
    data: { cancelled: false },
  });
  await expect(host.command("set_auto_retry", { enabled: coreRetry })).resolves.toMatchObject({
    success: true,
  });
}

describe("installed Pi RPC Claude resume contract", () => {
  test("recovers with and without core retry, then preserves the edit when settlement is aborted", async () => {
    const host = start();
    try {
      const firstId = await assertRecovery(host, {
        failed: 1,
        total: 2,
        expectedPhases: ["extension_ui_request"],
        coreOutcomes: [],
        driveCore: async () => {
          await Promise.resolve();
        },
      });
      await replaceSession(host, true);
      const secondId = await assertRecovery(host, {
        failed: 2,
        total: 3,
        expectedPhases: ["auto_retry_start", "auto_retry_end", "extension_ui_request"],
        coreOutcomes: [false],
        driveCore: driveCoreRetry,
      });
      expect(secondId).not.toBe(firstId);
      await replaceSession(host, false);
      const abortState = await host.command("get_state");
      expect(abortState.success).toBe(true);
      const abortId = row(abortState.data).sessionId;
      expect(typeof abortId).toBe("string");
      expect([firstId, secondId]).not.toContain(abortId);
      await assertAbortKeepsOmission(host);
    } finally {
      await host.stop();
    }
  });
});
