import assert from "node:assert/strict";
import { describe, expect, test } from "vitest";
import { fromRepo, waitForHold, waitForRelease, withHost } from "./darwin-host";
import type { Host, HostSettings } from "./darwin-host";

const CLI = [
  fromRepo("node_modules/.bin/pi"),
  "--mode",
  "rpc",
  "--offline",
  "--no-session",
  "--no-extensions",
  "-e",
  fromRepo("packages/pi-coffee/test/fixtures/coffee-pi.ts"),
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--no-themes",
  "--no-tools",
  "--no-approve",
  "--model",
  "coffee-offline/scripted",
];

const SETTINGS = {
  packages: [],
  cacheWarming: "off",
  compaction: { enabled: true, reserveTokens: 5000, keepRecentTokens: 50 },
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 5 },
} satisfies HostSettings;

function send(
  host: Host,
  fields: { type: string; id?: string; message?: string; confirmed?: boolean },
): void {
  host.send(JSON.stringify(fields));
}

async function responseRow(host: Host, id: string) {
  return host.wait((item) => item.id === id && item.type === "response", `RPC response ${id}`);
}

async function response(host: Host, id: string) {
  const row = await responseRow(host, id);
  expect(row).toMatchObject({ success: true });
  return row.data;
}

function startPrompt(host: Host, tag: string): void {
  send(host, { id: tag, type: "prompt", message: `${tag}: ${"Test conversation. ".repeat(80)}` });
}

async function settled(host: Host, count: number): Promise<void> {
  await host.wait(
    (row) => row === host.rows.filter(({ type }) => type === "agent_settled")[count - 1],
    `Pi settlement ${count}`,
  );
}

async function seed(host: Host, tag: string, count: number): Promise<void> {
  startPrompt(host, tag);
  await response(host, tag);
  await settled(host, count);
  const pid = host.pids().at(-1);
  expect(pid).toBeDefined();
  await waitForRelease(Number(pid));
}

async function barrier(host: Host, title: string) {
  const row = await host.wait(
    (item) => item.type === "extension_ui_request" && item.title === title,
    title,
  );
  const { id } = row;
  assert.ok(id !== undefined);
  return (confirmed = true) => {
    send(host, { type: "extension_ui_response", id, confirmed });
  };
}

async function assertInRun(host: Host): Promise<void> {
  await seed(host, "seed", 1);
  startPrompt(host, "RETRY_COFFEE");
  await response(host, "RETRY_COFFEE");
  const retry = await barrier(host, "Coffee core retry in progress");
  expect(host.rows.filter(({ type }) => type === "auto_retry_start")).toHaveLength(1);
  const pids = host.pids();
  expect(pids).toHaveLength(2);
  const pid = Number(pids.at(-1));
  await waitForHold(pid);
  retry();
  const compact = await barrier(host, "Coffee threshold compaction in progress");
  expect(host.pids()).toStrictEqual(pids);
  await waitForHold(pid);
  compact();
  await settled(host, 2);
  expect(host.rows.filter(({ type }) => type === "compaction_end")).toMatchObject([
    { result: { summary: "Synthetic summary" } },
  ]);
  await waitForRelease(pid);
}

describe.skipIf(process.platform !== "darwin")(
  "Coffee in pinned Pi RPC (requires macOS power assertions)",
  () => {
    test("CF10 holds the same assertion through core retry and in-run compaction", async () => {
      await withHost(CLI, SETTINGS, assertInRun);
    }, 12_000);
  },
);

async function atCompaction(host: Host, reason: "manual" | "threshold", before: number) {
  const complete = await barrier(host, `Coffee ${reason} compaction in progress`);
  const children = host.pids().slice(before);
  expect(children).toHaveLength(1);
  const [pid] = children;
  assert.ok(pid !== undefined);
  await waitForHold(pid);
  return { complete, pid };
}

async function seedForCompaction(host: Host): Promise<void> {
  await seed(host, "seed", 1);
  await seed(host, "ABORTED_COFFEE", 2);
}

async function assertPrelude(host: Host): Promise<void> {
  await seedForCompaction(host);
  const before = host.pids().length;
  startPrompt(host, "PRELUDE_RUN_COFFEE");
  const { complete, pid } = await atCompaction(host, "threshold", before);
  complete();
  const finishRun = await barrier(host, "Coffee run after compaction");
  await response(host, "PRELUDE_RUN_COFFEE");
  expect(host.pids().slice(before)).toStrictEqual([pid]);
  await waitForHold(pid);
  finishRun();
  await settled(host, 3);
  await waitForRelease(pid);
}

async function assertIdleWithoutRun(host: Host, pid: number, since: number): Promise<void> {
  send(host, { type: "get_state", id: "idle" });
  await expect(response(host, "idle")).resolves.toMatchObject({
    isStreaming: false,
    isCompacting: false,
  });
  await waitForRelease(pid);
  expect(host.child.exitCode).toBeNull();
  expect(host.child.signalCode).toBeNull();
  expect(host.rows.slice(since).map(({ type }) => type)).not.toContain("agent_start");
  expect(host.rows.slice(since).map(({ type }) => type)).not.toContain("agent_settled");
}

async function assertFailedPreparation(host: Host): Promise<void> {
  await seedForCompaction(host);
  const since = host.rows.length;
  const before = host.pids().length;
  const prompt = "FAILED_PREPARATION_COFFEE";
  startPrompt(host, prompt);
  const { complete, pid } = await atCompaction(host, "threshold", before);
  complete();
  const rejected = await responseRow(host, prompt);
  expect(rejected.success).toBe(false);
  expect(rejected.error).toContain("reading 'length'");
  expect(host.rows.slice(since).filter(({ type }) => type === "compaction_end")).toMatchObject([
    { result: { summary: "Synthetic summary" } },
  ]);
  await assertIdleWithoutRun(host, pid, since);
}

async function assertManualCompaction(host: Host, confirmed: boolean): Promise<void> {
  await seedForCompaction(host);
  const since = host.rows.length;
  const before = host.pids().length;
  send(host, { type: "compact", id: "manual" });
  const { complete, pid } = await atCompaction(host, "manual", before);
  complete(confirmed);
  await expect(responseRow(host, "manual")).resolves.toMatchObject(
    confirmed
      ? { success: true, data: { summary: "Synthetic summary" } }
      : { success: false, error: "Compaction cancelled" },
  );
  await assertIdleWithoutRun(host, pid, since);
}

describe.skipIf(process.platform !== "darwin")(
  "Compaction outside an agent run (requires macOS)",
  () => {
    test("CF10 holds during pre-run compaction and keeps the same PID through settlement", async () => {
      await withHost(CLI, SETTINGS, assertPrelude);
    }, 11_000);

    test("releases after compaction succeeds but run preparation fails without settlement", async () => {
      await withHost(CLI, SETTINGS, assertFailedPreparation);
    }, 11_000);

    test("holds during standalone RPC compaction and releases without a run", async () => {
      await withHost(CLI, SETTINGS, async (host) => assertManualCompaction(host, true));
    }, 11_000);

    test("releases when a hook cancels standalone RPC compaction", async () => {
      await withHost(CLI, SETTINGS, async (host) => assertManualCompaction(host, false));
    }, 11_000);
  },
);
