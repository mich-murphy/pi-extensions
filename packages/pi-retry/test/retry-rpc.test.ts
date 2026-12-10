import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { beforeAll, describe, expect, test } from "vitest";

const DEADLINE = 3500;
const FIXTURE = fileURLToPath(new URL("./fixtures/retry-rpc.ts", import.meta.url));
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const PI = "@earendil-works/pi-coding-agent";
const TASK = "Keep this synthetic task in context";
type Scenario = "abort" | "resume" | "core";

const decodeWire = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optional(Schema.String),
      success: Schema.optional(Schema.Boolean),
      title: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
      message: Schema.optional(Schema.Unknown),
      data: Schema.optional(Schema.Unknown),
      aborted: Schema.optional(Schema.Boolean),
    }),
  ),
);
type Row = ReturnType<typeof decodeWire>;
type Matches = (row: Row) => boolean;
const parseEntries = Schema.decodeUnknownSync(
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        customType: Schema.optional(Schema.String),
        content: Schema.optional(Schema.Unknown),
      }),
    ),
  }),
);
const parseState = Schema.decodeUnknownSync(
  Schema.Struct({ sessionId: Schema.String, isStreaming: Schema.Boolean }),
);
const parseContext = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

function cliPath(): string {
  const dir = join(REPO, "node_modules", PI);
  const manifest = Schema.Struct({
    version: Schema.String,
    bin: Schema.Struct({ pi: Schema.String }),
  });
  const checkout = Schema.Struct({ devDependencies: Schema.Record(Schema.String, Schema.String) });
  const { version, bin } = Schema.decodeUnknownSync(Schema.fromJsonString(manifest))(
    readFileSync(join(dir, "package.json"), "utf8"),
  );
  const { devDependencies } = Schema.decodeUnknownSync(Schema.fromJsonString(checkout))(
    readFileSync(join(REPO, "package.json"), "utf8"),
  );
  expect(version).toBe(devDependencies[PI]);
  return join(dir, bin.pi);
}

function launch(root: string, scenario: Scenario) {
  const [home, agent, cwd, tmp] = [
    join(root, "home"),
    join(root, "agent"),
    join(root, "cwd"),
    join(root, "tmp"),
  ];
  for (const dir of [home, agent, cwd, tmp]) {
    mkdirSync(dir);
  }
  const record = join(root, "requests.jsonl");
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      packages: [],
      cacheWarming: "off",
      compaction: { enabled: false },
      retry: { enabled: scenario === "core", maxRetries: 1, baseDelayMs: 5 },
      piRetry: { transient: { delaysMinutes: [0.001] } },
    }),
  );
  const child = spawn(
    process.execPath,
    [
      cliPath(),
      "--mode",
      "rpc",
      "--offline",
      "--no-session",
      "--no-extensions",
      "-e",
      FIXTURE,
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-themes",
      "--no-tools",
      "--no-approve",
      "--model",
      "retry-offline/scripted",
    ],
    {
      cwd,
      env: {
        HOME: home,
        PI_CODING_AGENT_DIR: agent,
        TMPDIR: tmp,
        NODE_DISABLE_COMPILE_CACHE: "1",
        PI_OFFLINE: "1",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
        RETRY_RPC_CASE: scenario,
        RETRY_RPC_RECORD: record,
      },
      stdio: "pipe",
    },
  );
  return { child, record };
}

function transcript() {
  const rows: Array<Row> = [];
  const listeners = new Set<() => void>();
  return {
    rows,
    receive(row: Row) {
      rows.push(row);
      for (const notify of listeners) {
        notify();
      }
    },
    async wait(match: Matches, description: string, diagnostics: () => string) {
      const result = Promise.withResolvers<Row>();
      const notify = () => {
        const found = rows.find((row) => match(row));
        if (found !== undefined) {
          result.resolve(found);
        }
      };
      listeners.add(notify);
      notify();
      const timer = setTimeout(() => {
        result.reject(new Error(`Missing ${description}: ${diagnostics()}`));
      }, DEADLINE);
      try {
        return await result.promise;
      } finally {
        clearTimeout(timer);
        listeners.delete(notify);
      }
    },
  };
}

function readWire(input: Readable, receive: (row: Row) => void): void {
  let partial = "";
  input.setEncoding("utf8").on("data", (text: string) => {
    const lines = `${partial}${text}`.split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      try {
        receive(decodeWire(line));
      } catch (error) {
        receive({ type: "bad_wire", error: String(error) });
      }
    }
  });
}

function rpc(root: string, scenario: Scenario) {
  const { child, record } = launch(root, scenario);
  const stream = transcript();
  let id = 0;
  let stderr = "";
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
  });
  child.on("error", (error) => {
    stderr += error.message;
  });
  child.stdin.on("error", (error) => {
    stderr += error.message;
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  readWire(child.stdout, (row) => {
    stream.receive(row);
  });
  const send = (row: { id: string; type: string; message?: string; confirmed?: boolean }) => {
    child.stdin.write(`${JSON.stringify(row)}\n`);
  };
  const wait = async (match: Matches, description: string) =>
    stream.wait(match, description, () => `${stderr}\n${JSON.stringify(stream.rows)}`);
  return {
    rows: stream.rows,
    wait,
    async request(type: string, fields: { message?: string } = {}) {
      const requestId = String(++id);
      send({ id: requestId, type, ...fields });
      const response = await wait(
        (row) => row.type === "response" && row.id === requestId,
        `${type} response`,
      );
      assert.equal(response.success, true, JSON.stringify(response));
      return response.data;
    },
    confirm(row: Row) {
      assert.ok(row.id !== undefined);
      send({ type: "extension_ui_response", id: row.id, confirmed: true });
    },
    requests: () =>
      readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .map((line) => parseContext(line)),
    async close() {
      child.kill("SIGKILL");
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        timeout.reject(new Error("Pi did not exit"));
      }, DEADLINE);
      try {
        await Promise.race([closed, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

type Client = ReturnType<typeof rpc>;

async function runPi<T>(scenario: Scenario, body: (client: Client) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "pi-retry-rpc-"));
  try {
    const client = rpc(root, scenario);
    try {
      const result = await body(client);
      expect(
        client.rows.filter(({ type }) => type === "extension_error" || type === "bad_wire"),
      ).toStrictEqual([]);
      return result;
    } finally {
      await client.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function settled(client: Client) {
  return client.rows.filter(({ type }) => type === "agent_settled");
}

async function waitForTick(client: Client) {
  return client.wait(({ title }) => title === "Advance synthetic retry clock", "clock control");
}

async function runAbort(client: Client) {
  await client.request("prompt", { message: TASK });
  const barrier = await client.wait(
    ({ title }) => title === "Release settlement barrier",
    "settle barrier",
  );
  const abort = client.request("abort");
  await Promise.all([
    abort,
    (async () => {
      const awaitingRelease = parseState(await client.request("get_state"));
      expect(awaitingRelease.isStreaming).toBe(true);
      client.confirm(barrier);
    })(),
  ]);
  expect(settled(client)).toMatchObject([{ aborted: true }]);
  const tick = await waitForTick(client);
  client.confirm(tick);
  await client.wait(({ message }) => message === "Synthetic tick completed", "due tick");
  const history = parseEntries(await client.request("get_entries")).entries;
  return {
    pending: tick.message,
    omissions: history.filter(({ type }) => type === "context_edit").length,
    requests: client.requests().length,
  };
}

function recoveryMarker(history: ReturnType<typeof parseEntries>) {
  return history.entries.filter(({ customType }) => customType === "retry");
}

async function assertRecovery(
  client: Client,
  expectedPhases: ReadonlyArray<string>,
  initialRequests: number,
) {
  const initial = parseState(await client.request("get_state"));
  await client.request("prompt", { message: TASK });
  const tick = await waitForTick(client);
  await client.wait(({ type }) => type === "agent_settled", "initial agent settlement");
  assert.equal(tick.message, "1", "extension timer armed exactly once");
  expect(recoveryMarker(parseEntries(await client.request("get_entries")))).toHaveLength(0);
  expect(retryPhases(client.rows)).toStrictEqual(expectedPhases);
  const before = client.requests();
  expect(before).toHaveLength(initialRequests);
  client.confirm(tick);
  await client.wait((row) => row === settled(client)[1], "autonomous recovery settlement");
  const history = parseEntries(await client.request("get_entries"));
  expect(recoveryMarker(history)).toMatchObject([
    { type: "custom_message", content: "Retried after a transient provider error (attempt 1)" },
  ]);
  expect(parseState(await client.request("get_state")).sessionId).toBe(initial.sessionId);
  expect(settled(client)).toMatchObject([{ aborted: false }, { aborted: false }]);
  expect(client.rows.findLast(({ type }) => type === "message_end")?.message).toMatchObject({
    role: "assistant",
    stopReason: "stop",
    content: [{ text: "Recovered offline" }],
  });
  const requests = client.requests();
  expect(requests).toHaveLength(before.length + 1);
  expect(requests.at(-1)).toStrictEqual(before[0]);
  expect(JSON.stringify(requests.at(-1))).toContain(TASK);
  expect(JSON.stringify(requests.at(-1))).not.toContain("FAILED_OFFLINE_ATTEMPT");
}

function retryPhases(rows: ReadonlyArray<Row>) {
  return rows.flatMap(({ type, message, success }) => {
    if (type === "auto_retry_start") {
      return ["core-start"];
    }
    if (type === "auto_retry_end") {
      return [success === false ? "core-exhausted" : "core-success"];
    }
    if (
      type === "extension_ui_request" &&
      typeof message === "string" &&
      message.startsWith("Provider error.")
    ) {
      return ["extension-armed"];
    }
    return [];
  });
}

describe.skipIf(process.platform === "win32")(
  "real Pi RPC (POSIX child termination required)",
  () => {
    test("RT17 resumes autonomously after a single RPC prompt", async () => {
      await runPi("resume", async (client) => assertRecovery(client, ["extension-armed"], 1));
    }, 10_000);

    test("RT18 starts extension backoff only after Pi exhausts its core retries", async () => {
      await runPi("core", async (client) =>
        assertRecovery(client, ["core-start", "core-exhausted", "extension-armed"], 2),
      );
    }, 10_000);

    describe("abort after retry arms during the settlement boundary", () => {
      let observation: Awaited<ReturnType<typeof runAbort>>;
      beforeAll(async () => {
        observation = await runPi("abort", runAbort);
      }, 10_000);

      test("RT08 leaves no armed retry or autonomous request after abort", () => {
        const { pending, requests } = observation;
        expect({ pending, requests }).toStrictEqual({ pending: "0", requests: 1 });
      });

      test("Pi's documented commit-on-abort behaviour preserves one failed-attempt context edit", () => {
        expect(observation.omissions).toBe(1);
      });
    });
  },
);
