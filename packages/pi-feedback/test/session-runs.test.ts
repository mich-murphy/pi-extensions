import { describe, expect, test } from "vitest";
import { deriveGroups } from "../queue.ts";
import {
  createHost,
  createLedger,
  createSession,
  ledgerFaults,
  rowAt,
  rowId,
} from "./support/index.ts";

const enoent = "ENOENT: no such file or directory, open 'missing.txt'";
const params = {
  kind: "tool_error",
  area: "pi",
  component: "read",
  summary: "The read failed",
  expected: "Read a file",
  actual: enoent,
  impact: "blocked",
} as const;
const model = { provider: "claude", id: "claude-opus" };
const readGroup = "a342c7c6a354";
const timeoutGroup = "12a70f75fd7d";
const timeout = "Command timed out after 10 seconds";
const stamp = {
  at: rowAt(1),
  session: "session-a",
  parentOrSelf: "session-a",
  piVersion: "1.10.0",
  model: "claude/claude-opus",
};

function readFailure(toolCallId: string, id = 1) {
  return {
    ...stamp,
    id: rowId(id),
    type: "signal",
    toolCallId,
    owner: "unattributed",
    fingerprint: `read: ${enoent}`,
    tool: "read",
    error: enoent,
  };
}

function completion(text: string) {
  return { isError: true, result: { content: [{ type: "text", text }] } };
}

describe("Feedback run boundaries", () => {
  test("one linked model report marks the failure blocked without increasing its count or rate", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model });
    await host.startRun();
    await host.success("read", "read-0");
    await host.failure("read", "read-1", enoent);
    const details = { status: "recorded", group: readGroup, owner: "unattributed" };
    await expect(host.submit(params)).resolves.toStrictEqual({
      details,
      structuredContent: details,
      content: [
        {
          type: "text",
          text: `Recorded in group ${readGroup} (owner unattributed). Carry on with the task.`,
        },
      ],
    });
    await host.endRun();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toStrictEqual([
      readFailure("read-1"),
      {
        ...stamp,
        id: rowId(2),
        type: "report",
        owner: "unattributed",
        fingerprint: "pi: read/tool_error",
        kind: "tool_error",
        area: "pi",
        component: "read",
        summary: "The read failed",
        expected: "Read a file",
        actual: enoent,
        impact: "blocked",
        toolCallIds: ["read-1"],
      },
      { ...stamp, id: rowId(3), type: "calls", tools: { read: { calls: 2, failures: 1 } } },
    ]);
    expect(deriveGroups(events)).toMatchObject([
      {
        id: readGroup,
        fingerprint: `read: ${enoent}`,
        owner: "unattributed",
        records: 1,
        sessions: 1,
        blocked: true,
        linkedReports: [rowId(2)],
        tool: "read",
        rate: { calls: 2, records: 1, rate: 0.5 },
        rateBeforeResolve: null,
      },
    ]);
  });

  test.each([
    {
      intervening: "tool result",
      send: async (host: ReturnType<typeof createHost>) =>
        host.message({
          role: "toolResult",
          toolCallId: "b1",
          toolName: "bash",
          content: [{ type: "text", text: "OK" }],
          isError: false,
          timestamp: 0,
        }),
      cause: { cause: "parallel-batch" },
    },
    {
      intervening: "empty assistant reply",
      send: async (host: ReturnType<typeof createHost>) => host.assistant([]),
      cause: {},
    },
  ])("the top-level batch reflects a subsequent $intervening", async ({ send, cause }) => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const dir = "/tmp/claude-1/-home-u-dev-x/0a1b/scratchpad";
    const path = `${dir}/a.png`;
    const bash = { name: "bash", id: "b1", args: { command: `mkdir -p ${dir}` } };
    const read = { name: "read", id: "r1", args: { path } };
    await host.assistant([bash, read]);
    await send(host);
    await host.call(read, completion(`ENOENT: '${path}'`));
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        {
          type: "signal",
          id: rowId(1),
          at: rowAt(1),
          session: "session-a",
          parentOrSelf: "session-a",
          piVersion: "1.10.0",
          owner: "unattributed",
          fingerprint: "read: ENOENT: '<path>'",
          tool: "read",
          error: `ENOENT: '${path}'`,
          toolCallId: "r1",
          ...cause,
        },
      ],
    });
  });

  test("a user report names the real sorted failure groups, excluding successful tools", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model });
    await host.startRun();
    await host.failure("read", "read-1", enoent);
    await host.failure("bash", "bash-1", timeout);
    await host.success("read", "read-2");
    await host.command("  the read kept failing  ");
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        readFailure("read-1"),
        {
          ...stamp,
          id: rowId(2),
          type: "signal",
          toolCallId: "bash-1",
          tool: "bash",
          error: timeout,
          owner: "unattributed",
          fingerprint: "bash: Command timed out after <n> seconds",
        },
        {
          ...stamp,
          id: rowId(3),
          type: "user",
          owner: "unattributed",
          fingerprint: "user/the read kept failing",
          reason: "the read kept failing",
          toolCallIds: ["read-1", "bash-1"],
        },
      ],
    });
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Feedback recorded in groups ${timeoutGroup}, ${readGroup}, with the failed tool calls of this run.`,
      },
    ]);
    expect(host.session().getEntries()).toMatchObject([
      {
        type: "custom",
        customType: "feedback-report",
        data: { group: timeoutGroup, owner: "unattributed", summary: "the read kept failing" },
      },
    ]);
  });

  test("user reporting freezes pending old-run writes, excludes foreign sessions and does not leak after reset", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model });
    await host.startRun();
    await host.failure("read", "read-0", enoent);
    await host.switchSession(createSession("session-b"));
    await host.failure("bash", "foreign", timeout);
    await host.switchSession(createSession());
    const pending = { name: "read", id: "read-1" };
    await host.startCall(pending);
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true }]);
    const writing = host.endCall(pending, completion(enoent));
    await fault.rule(0).reached;
    const reporting = host.command("  the read kept failing  ");
    await host.startRun();
    const afterReset = host.command("  the read kept failing  ");
    fault.rule(0).release();
    await Promise.all([writing, reporting, afterReset]);
    fault.restore();
    await host.command("the read kept failing");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", session: "session-a", toolCallId: "read-0" },
      { type: "signal", session: "session-b", toolCallId: "foreign" },
      { type: "signal", session: "session-a", toolCallId: "read-1" },
      {
        type: "user",
        session: "session-a",
        reason: "the read kept failing",
        toolCallIds: ["read-0", "read-1"],
      },
      { type: "user", session: "session-a", reason: "the read kept failing" },
      { type: "user", session: "session-a", reason: "the read kept failing" },
    ]);
    expect(events.at(-2)).not.toHaveProperty("toolCallIds");
    expect(events.at(-1)).not.toHaveProperty("toolCallIds");
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Feedback recorded in group ${readGroup}, with the failed tool calls of this run.`,
      },
      {
        level: "info",
        text: "Feedback recorded in group b48fadd08cd8. No failed tool calls in this run to link it to.",
      },
      {
        level: "info",
        text: "Feedback recorded in group b48fadd08cd8. No failed tool calls in this run to link it to.",
      },
    ]);
  });

  test("a user report after turn end can link the latest run but not a failed pending write", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.startRun();
    await host.failure("read", "read-1", enoent);
    await host.endRun();
    const fault = ledgerFaults(ledger.file, [{ operation: "write", fail: "before", hold: true }]);
    const input = { name: "bash", id: "lost" };
    await host.startCall(input);
    const writing = host.endCall(input, completion(timeout));
    await fault.rule(0).reached;
    const reporting = host.command("the read kept failing");
    fault.rule(0).release();
    await Promise.all([writing, reporting]);
    fault.restore();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", toolCallId: "read-1" },
      { type: "calls" },
      { type: "user", reason: "the read kept failing", toolCallIds: ["read-1"] },
    ]);
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Feedback recorded in group ${readGroup}, with the failed tool calls of this run.`,
      },
    ]);
  });

  test("user link IDs are unique safe identifiers, capped to the latest 64", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const ids = [
      "read-0",
      ...Array.from({ length: 63 }, (_, i) => `read-${i + 1}`),
      "not recordable",
      "x".repeat(257),
      "password=hunter2",
      "read-63",
      "x".repeat(256),
    ];
    for (const id of ids) {
      await host.failure("read", id, enoent);
    }
    await host.command("the read kept failing");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toHaveLength(70);
    expect(events.at(-1)).toMatchObject({
      type: "user",
      toolCallIds: [...Array.from({ length: 63 }, (_, i) => `read-${i + 1}`), "x".repeat(256)],
    });
    await expect(ledger.readRaw()).resolves.not.toContain("hunter2");
  });
});
