import assert from "node:assert/strict";
import { beforeAll, describe, expect, test } from "vitest";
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

async function response(host: Host, id: string) {
  const row = await host.wait(
    (item) => item.id === id && item.type === "response",
    `RPC response ${id}`,
  );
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
  return () => {
    send(host, { type: "extension_ui_response", id, confirmed: true });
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

async function observePrelude(host: Host): Promise<Array<number>> {
  await seed(host, "seed", 1);
  await seed(host, "ABORTED_COFFEE", 2);
  const before = host.pids().length;
  startPrompt(host, "prelude");
  const compact = await barrier(host, "Coffee threshold compaction in progress");
  const during = host.pids().slice(before);
  compact();
  await response(host, "prelude");
  await settled(host, 3);
  expect(host.pids().length).toBeGreaterThan(before);
  return during;
}

describe.skipIf(process.platform !== "darwin")(
  "Compaction before a new Pi prompt (requires macOS)",
  () => {
    let during: Array<number>;
    beforeAll(async () => {
      during = await withHost(CLI, SETTINGS, observePrelude);
    }, 11_000);

    test("CF10 does not hold during pre-run compaction (documented limit)", () => {
      expect(during).toHaveLength(0);
    });
  },
);
