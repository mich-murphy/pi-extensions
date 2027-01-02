import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { LedgerEvent } from "../ledger.ts";
import { linkedGroups, linkedSignals, linkIndex } from "../links.ts";
import { deriveGroups } from "../queue.ts";
import {
  builtin,
  createHost,
  createLedger,
  createSession,
  ledgerFaults,
  report,
  rowId,
  signal,
} from "./support/index.ts";

const input = {
  kind: "tool_error",
  area: "pi",
  component: " Read ",
  summary: "Read failed",
  expected: "The file",
  actual: "Could not get the file",
  impact: "slowed",
} as const;
const readGroup = "1f37c976ed0b";
const claudeGroup = "50cebe279cc6";
const standalone = "61a674ef63e7";
const fail = ["read", "read-1", "ENOENT: missing.txt"] as const;

function reportLinks(events: ReadonlyArray<LedgerEvent>) {
  const reports = events.filter((row) => row.type === "report");
  return reports.map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) =>
        ["area", "component", "fingerprint", "owner", "toolCallIds"].includes(key),
      ),
    ),
  );
}

describe("links filed by model reports", () => {
  test("links the normalized tool in the report area and acknowledges its real group", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.startRun();
    await host.failure(...fail);
    await host.failure("bash", "bash-1", "Command timed out");
    const result = await host.submit(input);
    const acknowledgement = { status: "recorded", group: readGroup, owner: "unattributed" };
    expect(result).toStrictEqual({
      details: acknowledgement,
      structuredContent: acknowledgement,
      content: [
        {
          type: "text",
          text: `Recorded in group ${readGroup} (owner unattributed). Carry on with the task.`,
        },
      ],
    });
    expect(host.session().getEntries()).toMatchObject([
      {
        type: "custom",
        customType: "feedback-report",
        data: { owner: "unattributed", group: readGroup, summary: "Read failed" },
      },
    ]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi",
        component: " Read ",
        fingerprint: "pi: read/tool_error",
        owner: "unattributed",
        toolCallIds: ["read-1"],
      },
    ]);
    expect(deriveGroups(events)).toMatchObject([
      { tool: "bash", records: 1, linkedReports: [] },
      { id: readGroup, tool: "read", records: 1, linkedReports: [rowId(3)] },
    ]);
  });

  test("falls back only within the named repo package and not from an instructions report", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, {
      tools: [
        builtin("read"),
        builtin("bash"),
        {
          name: "pi_claude_sdk_validation_error",
          sourceInfo: {
            source: "extension",
            path: join(ledger.dir, "packages", "pi-claude", "index.ts"),
          },
        },
      ],
    });
    await host.start();
    await host.startRun();
    await host.failure(...fail);
    await host.failure("pi_claude_sdk_validation_error", "sdk-1", "Undeclared tool.");
    await host.failure("bash", "bash-1", "Command timed out");
    await host.submit({ ...input, area: "pi-claude", component: "sdk validation" });
    await host.submit({ ...input, area: "instructions", component: "bash", impact: "blocked" });
    const { events } = await ledger.read();
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi-claude",
        component: "sdk validation",
        fingerprint: "pi-claude: sdk validation/tool_error",
        owner: "pi-claude",
        toolCallIds: ["sdk-1"],
      },
      {
        area: "instructions",
        component: "bash",
        fingerprint: "instructions: bash/tool_error",
        owner: "unattributed",
      },
    ]);
    expect(deriveGroups(events)).toMatchObject([
      { tool: null, blocked: true, records: 1 },
      { tool: "bash", blocked: false, records: 1, linkedReports: [] },
      { tool: "read", blocked: false, records: 1, linkedReports: [] },
      {
        tool: "pi_claude_sdk_validation_error",
        blocked: false,
        records: 1,
        linkedReports: [rowId(4)],
      },
    ]);
  });

  test("links a Claude diagnostic from the builtin reader without linking an unrelated Bash call", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.failure("read", "read-1", "EACCES /tmp/claude-1/EXAMPLE");
    await host.failure("bash", "bash-1", "Command timed out");
    const result = await host.submit({ ...input, area: "pi-claude", component: "pi-claude" });
    expect(result.details).toStrictEqual({
      status: "recorded",
      group: claudeGroup,
      owner: "pi-claude",
    });
    const { events } = await ledger.read();
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi-claude",
        component: "pi-claude",
        fingerprint: "pi-claude: pi-claude/tool_error",
        owner: "pi-claude",
        toolCallIds: ["read-1"],
      },
    ]);
  });

  test("prefers a normalized tool match over another failure of the same owner", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.failure("read", "read-1", "EACCES /tmp/claude-1/EXAMPLE");
    await host.failure("pi_claude_sdk_validation_error", "sdk-1", "Undeclared tool.");
    const result = await host.submit({ ...input, area: "pi-claude", component: " ReAd " });
    expect(result.details).toStrictEqual({
      status: "recorded",
      group: claudeGroup,
      owner: "pi-claude",
    });
    const { events } = await ledger.read();
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi-claude",
        component: " ReAd ",
        fingerprint: "pi-claude: read/tool_error",
        owner: "pi-claude",
        toolCallIds: ["read-1"],
      },
    ]);
  });

  test("does not link a generic blocked installed-package report to an approval failure", async () => {
    const ledger = await createLedger();
    const owner = "@gotgenes/pi-subagents";
    const ownerDir = join(ledger.dir, "node_modules", owner);
    await mkdir(ownerDir, { recursive: true });
    await writeFile(join(ownerDir, "package.json"), JSON.stringify({ name: owner }));
    const host = createHost(ledger, {
      tools: [
        {
          name: "get_subagent_result",
          sourceInfo: { path: join(ownerDir, "dist", "index.js"), source: "extension" },
        },
      ],
    });
    await host.start();
    await host.failure("get_subagent_result", "approval", "Operator approval required");
    await host.submit({ ...input, area: owner, component: "worker lifecycle", impact: "blocked" });
    const { events } = await ledger.read();
    expect(reportLinks(events)).toStrictEqual([
      {
        area: owner,
        component: "worker lifecycle",
        owner,
        fingerprint: `${owner}: worker lifecycle/tool_error`,
      },
    ]);
    expect(deriveGroups(events)).toMatchObject([
      { owner, ownerDir, tool: null, records: 1, blocked: true },
      { owner, ownerDir, tool: "get_subagent_result", records: 1, blocked: false },
    ]);
  });

  test("keeps the accepting run's links while a report write is held, not after a new run", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.startRun();
    await host.failure("read", "read-old", "EACCES /tmp/claude-1/EXAMPLE");
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true, fail: "before" }]);
    const blocker = host.submit({ ...input, summary: "Earlier failed report" });
    await fault.rule(0).reached;
    const pending = host.submit({ ...input, component: "read", impact: "blocked" });
    await host.startRun();
    fault.rule(0).release();
    await expect(blocker).resolves.toMatchObject({ details: { status: "failed" } });
    const result = await pending;
    fault.restore();
    expect(result.details).toStrictEqual({
      status: "recorded",
      group: claudeGroup,
      owner: "pi-claude",
    });
    expect(result.content).toStrictEqual([
      {
        type: "text",
        text: `Recorded in group ${claudeGroup} (owner pi-claude). Carry on with the task.`,
      },
    ]);
    expect(host.session().getEntries()).toMatchObject([
      { customType: "feedback-report", data: { group: claudeGroup, owner: "pi-claude" } },
    ]);
    const before = await ledger.read();
    expect(deriveGroups(before.events)).toMatchObject([
      {
        id: claudeGroup,
        owner: "pi-claude",
        tool: "read",
        records: 1,
        blocked: true,
        linkedReports: [rowId(3)],
      },
    ]);
    await host.submit({ ...input, component: "read", summary: "Accepted after run restarted" });
    const after = await ledger.read();
    expect(reportLinks(after.events)).toStrictEqual([
      {
        area: "pi",
        component: "read",
        owner: "unattributed",
        fingerprint: "pi: read/tool_error",
        toolCallIds: ["read-old"],
      },
      { area: "pi", component: "read", owner: "unattributed", fingerprint: "pi: read/tool_error" },
    ]);
  });

  test("links and acknowledges the current group when another session reused its call ID", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.startRun();
    await host.failure("bash", "read-1", "shell refused access");
    await host.switchSession(createSession("different"));
    await host.failure(...fail);
    await expect(host.submit(input)).resolves.toMatchObject({
      details: { status: "recorded", group: readGroup, owner: "unattributed" },
    });
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi",
        component: " Read ",
        owner: "unattributed",
        fingerprint: "pi: read/tool_error",
        toolCallIds: ["read-1"],
      },
    ]);
  });

  test("does not link another session's failure even when it is still in the run", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    await host.startRun();
    await host.failure(...fail);
    await host.switchSession(createSession("different"));
    await host.submit(input);
    const { events } = await ledger.read();
    expect(reportLinks(events)).toStrictEqual([
      {
        area: "pi",
        component: " Read ",
        owner: "unattributed",
        fingerprint: "pi: read/tool_error",
      },
    ]);
  });
});

type Failure = readonly [tool: string, id: string, error: string];
const read = (id: string, error = "ENOENT: missing.txt"): Failure => ["read", id, error];
const bash = (id: string): Failure => ["bash", id, "Command timed out"];
const ids = Array.from({ length: 65 }, (_, index) => `read-${index}`);
const long = "a".repeat(256);
const secret = `ghp_${"q".repeat(25)}`;
const persisted = (component: string, links: ReadonlyArray<string> | undefined) => ({
  area: "pi",
  component,
  fingerprint: `pi: ${component}/tool_error`,
  owner: "unattributed",
  ...(links === undefined ? null : { toolCallIds: links }),
});

type Component = "read" | "bash";
const expectedGroup = (
  component: Component,
  links: ReadonlyArray<string> | undefined,
  failures: ReadonlyArray<Failure>,
) =>
  links === undefined
    ? { tool: null, records: 1 }
    : { tool: component, records: failures.filter(([name]) => name === component).length };
const expectedGroupId = (component: Component, links: ReadonlyArray<string> | undefined) =>
  links === undefined ? { bash: "42a89a5ba462", read: standalone }[component] : readGroup;

describe("unambiguous call IDs", () => {
  test.each([
    ["two distinct read groups", [read("missing"), read("denied", "EACCES")], "read", undefined],
    [
      "unsafe cross-tool ID outside the retained set",
      [read("good"), read("not recordable"), bash("not recordable")],
      "read",
      ["good"],
    ],
    [
      "all 64 retained, including a collision",
      [...ids.slice(0, 64).map((id) => read(id)), bash("read-0")],
      "read",
      undefined,
    ],
    [
      "65 candidates with the colliding ID evicted",
      [...ids.map((id) => read(id)), bash("read-0")],
      "read",
      ids.slice(1),
    ],
    [
      "unsafe ID still represents a competing candidate group",
      [read("good"), read("not recordable", "EACCES")],
      "read",
      undefined,
    ],
    ["retained ID names a different tool group", [read("same"), bash("same")], "bash", undefined],
    [
      "unique printable IDs at length limits",
      [
        read("!"),
        read("!"),
        read("~"),
        read(long),
        read(`${long}a`),
        read(""),
        read("x\t"),
        read("é"),
        read("\u007f"),
        read(secret),
        bash("unrelated"),
      ],
      "read",
      ["!", "~", long],
    ],
    [
      "deduplicates before retaining the last 64 IDs",
      [...ids.map((id) => read(id)), read("read-0")],
      "read",
      ids.slice(1),
    ],
    ["no recordable ID", [read(secret), read("with space")], "read", undefined],
  ] satisfies ReadonlyArray<
    readonly [string, ReadonlyArray<Failure>, Component, ReadonlyArray<string> | undefined]
  >)("links only unambiguous persisted IDs: %s", async (_, failures, component, links) => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.start();
    for (const failure of failures) {
      await host.failure(...failure);
    }
    const result = await host.submit({ ...input, component, impact: "blocked" });
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(reportLinks(events)).toStrictEqual([persisted(component, links)]);
    await expect(ledger.readRaw()).resolves.not.toContain(secret);
    const blocked = deriveGroups(events).filter((group) => group.blocked);
    expect(blocked).toMatchObject([expectedGroup(component, links, failures)]);
    expect(result.details).toStrictEqual({
      status: "recorded",
      owner: "unattributed",
      group: expectedGroupId(component, links),
    });
  });

  test("indexes saved links by session, cuts off future rows and returns distinct groups", () => {
    const opts = {
      owner: "unattributed",
      fingerprint: "read: ENOENT: missing.txt",
      toolCallId: "a",
    } as const;
    const a = signal(1, "same", opts);
    const b = signal(2, "same", { ...opts, toolCallId: "b" });
    const other = signal(3, "other", { ...opts, fingerprint: "different" });
    const future = signal(5, "same", { ...opts, fingerprint: "future" });
    const written = report(4, "same", { toolCallIds: ["b", "a", "absent"] });
    const index = linkIndex([a, b, other, future, written]);
    expect(linkedSignals(written, index)).toStrictEqual([b, a]);
    expect(linkedGroups(written, index)).toStrictEqual([
      { id: readGroup, owner: "unattributed", fingerprint: "read: ENOENT: missing.txt" },
    ]);
    expect(linkedSignals(report(6, "same"), index)).toStrictEqual([]);
  });
});
