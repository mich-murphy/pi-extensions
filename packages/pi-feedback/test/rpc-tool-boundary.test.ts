import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import type { RpcClient } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { FEEDBACK_NOTE_TYPE, FEEDBACK_TOOL } from "../feedback.ts";
import { readLedger } from "../ledger.ts";
import { reportParams } from "./property-fixture.ts";
import { runPrompt, withRpc } from "./rpc-fixture.ts";

function nested(summary: string) {
  const call = `await tools.harness_feedback(${JSON.stringify({ ...reportParams, summary })})`;
  return {
    name: "codemode",
    arguments: {
      code: `try { return JSON.stringify(${call}); } catch (error) { return "rejected: " + String(error); }`,
    },
  };
}

async function noteCount(client: RpcClient) {
  const { entries } = await client.getEntries();
  return entries.filter(
    (entry) => entry.type === "custom" && entry.customType === FEEDBACK_NOTE_TYPE,
  ).length;
}

async function checkInvalidCalls(client: RpcClient, ledger: string) {
  const validation = await runPrompt(client, "Try oversized feedback");
  const feedback = validation.filter(({ toolName }) => toolName === FEEDBACK_TOOL);
  expect(feedback).toMatchObject([
    { isError: true },
    { isError: true, parentToolCallId: "call-0-1" },
  ]);
  for (const { text } of feedback) {
    expect(text).toContain("summary");
  }
  const parent = validation.find(({ toolName }) => toolName === "codemode");
  expect(parent?.isError).toBe(false);
  expect(parent?.text).toContain("rejected:");
  expect(existsSync(ledger)).toBe(false);
  await expect(noteCount(client)).resolves.toBe(0);
}

async function checkBlockedCall(client: RpcClient, ledger: string) {
  mkdirSync(ledger, { recursive: true });
  try {
    const failed = await runPrompt(client, "Try valid feedback with a blocked ledger");
    expect(failed).toMatchObject([
      { toolName: FEEDBACK_TOOL, isError: true, structured: { status: "failed" } },
      { toolName: "codemode", isError: false },
    ]);
    expect(failed[1]?.text).toContain('{"status":"failed"}');
    await expect(noteCount(client)).resolves.toBe(0);
  } finally {
    rmdirSync(ledger);
  }
}

async function checkRetry(client: RpcClient) {
  const recorded = await runPrompt(client, "Retry valid feedback with a writable ledger");
  expect(recorded).toMatchObject([
    { toolName: FEEDBACK_TOOL, isError: false, structured: { status: "recorded" } },
    { toolName: "codemode", isError: false },
  ]);
  expect(recorded[1]?.text).toContain('"status":"recorded"');
  await expect(noteCount(client)).resolves.toBe(1);
}

describe("the real Pi feedback dispatch boundary", () => {
  test("rejects oversized direct and nested calls but decodes failed valid calls in codemode", async () => {
    await withRpc(async (rpc) => {
      const max = "s".repeat(200);
      const oversized = `${max}x`;
      rpc.script([
        [
          { name: FEEDBACK_TOOL, arguments: { ...reportParams, summary: oversized } },
          nested(oversized),
        ],
        [],
        [nested(max)],
        [],
        [nested(max)],
        [],
      ]);
      await rpc.start(
        ["--no-session", "-e", "builtin:codemode", "--tools", "+codemode"],
        async (client) => {
          await checkInvalidCalls(client, rpc.ledger);
          await checkBlockedCall(client, rpc.ledger);
          await checkRetry(client);
        },
      );
      await expect(readLedger(rpc.ledger)).resolves.toMatchObject({
        events: [{ type: "report", summary: max }],
        skipped: 0,
      });
    });
  }, 20_000);
});
