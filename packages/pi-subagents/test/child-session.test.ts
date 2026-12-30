import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { childSessions } from "../child-session.ts";
import { CHILD_RPC, RUN_ENTRY } from "../contract.ts";
import { childInput } from "./fixtures/child-input.ts";

let cwd: string;
const parentSession = "bare-parent";
const time = new Date(0).toISOString();

async function fork(before?: string) {
  const parentSessionFile = join(cwd, "parent.jsonl");
  const header = { type: "session", version: 3, id: parentSession, cwd, timestamp: time };
  const first = {
    type: "message",
    id: "previous",
    parentId: null,
    timestamp: time,
    message: { role: "user", content: "earlier request", timestamp: 0 },
  };
  const next = {
    ...first,
    id: "current",
    parentId: first.id,
    message: { ...first.message, content: "the spawning turn" },
  };
  await writeFile(
    parentSessionFile,
    [header, first, next].map((entry) => `${JSON.stringify(entry)}\n`).join(""),
  );
  return childSessions.create({
    parentSession,
    parentSessionFile,
    cwd,
    context: "fork",
    ...(before !== undefined && { forkBeforeEntryId: before }),
  });
}

function assistant(text: string, stopReason: "stop" | "toolUse") {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason,
    provider: "fixture",
    model: "one",
    api: "fixture",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  } satisfies Parameters<SessionManager["appendMessage"]>[0];
}

async function recipient() {
  const { agent } = await childInput(cwd, "task", []);
  return { ...agent, ...(await fork("previous")) };
}

describe("ChildSessions", () => {
  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "pi-subagents-b-session-"));
  });
  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  test("forking on the first turn does not copy the spawning turn", async () => {
    const { sessionFile } = await fork();
    expect(SessionManager.open(sessionFile, cwd).getEntries()).toStrictEqual([]);
  });

  test("fork copies only the earlier branch and writes a bare parent session ID", async () => {
    const { sessionFile } = await fork("previous");
    const session = SessionManager.open(sessionFile, cwd);
    expect(session.getHeader()?.parentSession).toBe(parentSession);
    expect(session.getEntries().map(({ id }) => id)).toStrictEqual(["previous"]);
  });

  test("folder change preserves the fork's bare parent ID, identity, and entries", async () => {
    const prepared = await fork("previous");
    const { agent } = await childInput(cwd, "task", []);
    const target = await mkdtemp(join(cwd, "relocated-"));
    const moved = await childSessions.relocate({ ...agent, ...prepared }, target);
    expect(moved.conversation).toBe(prepared.conversation);
    expect(moved.sessionFile).not.toBe(prepared.sessionFile);
    const session = SessionManager.open(moved.sessionFile, target);
    expect(session.getHeader()).toMatchObject({
      cwd: target,
      parentSession,
      id: prepared.conversation,
    });
    expect(session.getEntries().map(({ id }) => id)).toStrictEqual(["previous"]);
  });

  test("reads outcomes and message IDs for the selected run only", async () => {
    const { sessionFile } = await fork("previous");
    const session = SessionManager.open(sessionFile, cwd);
    const outcome = { state: "answered", text: "old answer" };
    session.appendCustomEntry(RUN_ENTRY, { run: "completed", state: "started" });
    session.appendMessage({ role: "user", content: "first", timestamp: 0 });
    session.appendCustomEntry(RUN_ENTRY, { run: "completed", state: "answered", outcome });
    session.appendCustomMessageEntry(CHILD_RPC.messageCommand, "steer", true, { id: "steer" });
    session.appendCustomEntry(RUN_ENTRY, { run: "completed", state: "ended", outcome });
    session.appendCustomEntry(RUN_ENTRY, { run: "interrupted", state: "started" });
    session.appendMessage({ role: "user", content: "new", timestamp: 0 });
    session.appendCustomMessageEntry(CHILD_RPC.messageCommand, "new steer", true, { id: "new" });
    expect(childSessions.readRun(sessionFile, "completed", "task")).toStrictEqual({
      ended: true,
      outcomes: [outcome, outcome],
      taken: new Map([
        ["task", 0],
        ["steer", 1],
      ]),
    });
    expect(childSessions.readRun(sessionFile, "interrupted", "second")).toStrictEqual({
      ended: false,
      outcomes: [],
      taken: new Map([
        ["second", 0],
        ["new", 0],
      ]),
    });
  });

  test("does not infer a final answer from an unfinished tool step", async () => {
    const { sessionFile } = await fork("previous");
    const session = SessionManager.open(sessionFile, cwd);
    session.appendCustomEntry(RUN_ENTRY, { run: "unfinished", state: "started" });
    session.appendMessage({ role: "user", content: "task", timestamp: 0 });
    session.appendMessage(assistant("tool preamble", "toolUse"));
    expect(childSessions.readRun(sessionFile, "unfinished", "task")).toStrictEqual({
      ended: false,
      outcomes: [],
      taken: new Map([["task", 0]]),
    });
  });

  test("does not create a replacement for a missing transcript", async () => {
    const agent = await recipient();
    await rm(agent.sessionFile);
    await expect(childSessions.relocate(agent, cwd)).rejects.toThrow("transcript");
    await expect(readFile(agent.sessionFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("refuses to resume another conversation's transcript", async () => {
    const agent = { ...(await recipient()), conversation: "other" };
    await expect(childSessions.relocate(agent, cwd)).rejects.toThrow("transcript");
    expect(SessionManager.open(agent.sessionFile, cwd).getEntries()).toMatchObject([
      { id: "previous" },
    ]);
  });
});
