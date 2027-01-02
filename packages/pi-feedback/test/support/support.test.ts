import { appendFile, rename } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { compactLedger } from "../../compact.ts";
import { appendEvent, writeEvent } from "../../ledger.ts";
import {
  BASE_TIME,
  COMPACT_TIME,
  G,
  builtin,
  calls,
  captureCli,
  createClock,
  createHost,
  createLedger,
  createSession,
  dismiss,
  excluded,
  ledgerFaults,
  legacySearchOutcome,
  reopen,
  report,
  resolve,
  rowAt,
  rowId,
  sessionId,
  signal,
  triage,
  user,
} from "./index.ts";

const params = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path changed",
  expected: "One path",
  actual: "A new path",
  impact: "slowed",
} as const;

describe("shared feedback fixtures", () => {
  test("creates an isolated host with the registered tool, command, and renderer", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    expect(host.active()).toStrictEqual(["read", "bash", "harness_feedback"]);
    expect([...host.commands.keys()]).toStrictEqual(["feedback"]);
    expect([...host.renderers.keys()]).toStrictEqual(["feedback-report"]);
    expect(host.registrations.map(({ name }) => name)).toStrictEqual(["harness_feedback"]);
  });

  test("restores a loadout without losing tools waiting for registration", async () => {
    const host = createHost(await createLedger(), {
      loadout: ["read", "bash", "harness_feedback", "late"],
    });
    await host.command("off");
    expect(host.pending()).toStrictEqual(["late"]);
    expect(host.tools.get("harness_feedback")?.exposure).toBe("hidden");
    expect(host.declarations()).toStrictEqual(["read", "bash"]);
    expect(host.active()).toStrictEqual(["read", "bash"]);
    await expect(host.dispatch(params)).rejects.toThrow("harness_feedback is not active.");
    await expect(host.submit(params)).resolves.toMatchObject({ details: { status: "off" } });
    host.registerTool({ ...builtin("late"), defaultActive: false });
    expect(host.pending()).toStrictEqual([]);
    expect(host.active()).toStrictEqual(["read", "bash", "late"]);
    await host.command("on");
    expect(host.active()).toStrictEqual(["read", "bash", "late", "harness_feedback"]);
    const latest = host.reopen({
      loadout: ["read", "bash", "harness_feedback", "late"],
      excludeTools: ["harness_feedback"],
    });
    await latest.start("reload");
    await latest.command("on");
    expect(latest.tools.has("harness_feedback")).toBe(false);
    expect(latest.active()).toStrictEqual(["read", "bash"]);
    expect(latest.pending()).toStrictEqual(["late"]);
    latest.pi.setActiveTools(["bash"]);
    expect(latest.pending()).toStrictEqual([]);
  });

  test("separates all saved entries from a branch and copies only the fork path", async () => {
    const original = createSession(sessionId(1));
    const root = original.appendCustom("example", "root");
    original.appendCustom("example", "other branch");
    original.branchAt(root.id);
    const child = original.appendCustom("pi-feedback-toggle", {
      version: 1,
      enabled: false,
      sessionId: "01a21000-8801-7000-8000-000000000001",
    });
    const fork = original.fork("fork", root.id);
    expect(original.getEntries().map(({ id }) => id)).toStrictEqual([
      "entry-1",
      "entry-2",
      "entry-3",
    ]);
    expect(original.getBranch().map(({ id }) => id)).toStrictEqual(["entry-1", "entry-3"]);
    expect(fork.getBranch().map(({ id }) => id)).toStrictEqual(["entry-1"]);
    expect(fork.getHeader()).toMatchObject({ id: "fork", parentSession: original.file });
    expect(original.fork("clone").getBranch()).toStrictEqual([root, child]);
    expect(original.reopen().getEntries()).toHaveLength(3);
  });

  test("reopens saved settings independently of entries that failed to save", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.command("off");
    host.hooks.beforeEntry = () => {
      throw new Error("synthetic save error");
    };
    await host.command("on");
    expect(host.notices.at(-1)?.text).toContain(
      "for now, but the setting could not be saved: synthetic save error.",
    );
    expect(
      host
        .session()
        .getEntries()
        .filter((entry) => entry.type === "custom")
        .map((entry) => entry.data),
    ).toStrictEqual([{ version: 1, enabled: false, sessionId: "session-a" }]);
    expect(host.active()).toContain("harness_feedback");
    const fresh = host.reopen();
    await fresh.start("reload");
    expect(fresh.active()).toStrictEqual(["read", "bash"]);
    await fresh.switchSession(createSession("session-b"), "new");
    expect(fresh.active()).toStrictEqual(["read", "bash", "harness_feedback"]);
  });

  test("awaits event handlers and shares unique row IDs across isolated registrations", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, {
      hasUI: false,
      model: { provider: "claude", id: "synthetic" },
    });
    await host.start();
    await host.startRun();
    const parent = { name: "codemode", id: "outer" };
    const assistant = await host.assistant([parent]);
    expect(assistant).toMatchObject({ id: "entry-1", parentId: null, type: "message" });
    await expect(
      host.call({ name: "read", id: "bad", parent: "missing" }, { result: {}, isError: false }),
    ).rejects.toThrow("No open parent tool call missing.");
    await host.startCall(parent);
    await host.call(
      { name: "read", id: "inner", parent: "outer" },
      { result: { content: [{ type: "text", text: "ENOENT" }] }, isError: true, durationMs: 0 },
    );
    await host.endCall(parent, { result: { content: [] }, isError: false });
    await host.success("read", "second");
    await host.endRun();
    await host.shutdown();
    const other = createHost(ledger, { session: createSession("session-b", { header: null }) });
    other.registerTool({
      name: "claude_helper",
      sourceInfo: { path: `${ledger.dir}/packages/pi-claude/index.ts`, source: "extension" },
    });
    await other.start();
    expect(other.validate(params)).toStrictEqual(params);
    expect(() => other.validate({ ...params, summary: "s".repeat(201) })).toThrow(
      "Validation failed",
    );
    await expect(other.dispatch(params)).resolves.toMatchObject({
      details: { status: "recorded", owner: "pi-claude" },
    });
    expect(host.statusCalls).toStrictEqual([]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      {
        type: "signal",
        session: "session-a",
        model: "claude/synthetic",
        toolCallId: "inner",
        id: "00000000-0000-4000-8000-000000000001",
      },
      {
        type: "calls",
        session: "session-a",
        tools: { codemode: { calls: 1, failures: 0 }, read: { calls: 2, failures: 1 } },
        id: "00000000-0000-4000-8000-000000000002",
      },
      {
        type: "report",
        session: "session-b",
        owner: "pi-claude",
        id: "00000000-0000-4000-8000-000000000003",
      },
    ]);
    expect(other.session().getEntries()).toMatchObject([
      {
        type: "custom",
        customType: "feedback-report",
        data: { owner: "pi-claude", summary: "Scratch path changed" },
      },
    ]);
    await other.shutdown();
  });

  test("writes fixture rows verbatim and captures both CLI streams", async () => {
    const ledger = await createLedger();
    const fixtures = [
      signal(1, "anchor"),
      excluded(2, "outside"),
      report(3, "model"),
      user(4, "human"),
      calls(5, "counts"),
      resolve(6),
      dismiss(7),
      reopen(8),
      triage(9),
      legacySearchOutcome(10),
    ];
    await ledger.writeRows(fixtures);
    const raw = await ledger.readRaw();
    expect(raw).toContain(
      '"fingerprint":"read: ENOENT","tool":"webfetch","error":"Request failed (404 Not Found)."',
    );
    expect(raw).toContain(
      '"type":"resolve","id":"00000000-0000-4000-8000-000000000006","at":"2026-11-25T00:00:00.006Z","group":"fc0ed2e59d4b"',
    );
    await expect(ledger.readLines()).resolves.toHaveLength(11);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [
        { type: "signal" },
        { type: "signal" },
        { type: "report" },
        { type: "user" },
        { type: "calls" },
        { type: "resolve" },
        { type: "dismiss" },
        { type: "reopen" },
        { type: "triage" },
        { type: "search-outcome" },
      ],
    });
    const help = await ledger.cli([]);
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toMatch(/^Usage:\n/u);
    const unknown = await captureCli(ledger.file, ["unknown"]);
    expect(unknown).toMatchObject({ code: 2, stdout: "" });
    expect(unknown.stderr).toMatch(/^Usage:\n/u);
  });

  test("sets fixture stamps and advances time without spending IDs", () => {
    const clock = createClock(19, BASE_TIME);
    expect(clock.now().toISOString()).toBe("2026-11-25T00:00:00.000Z");
    clock.advance(2);
    expect(clock.now().toISOString()).toBe("2026-11-25T00:00:00.002Z");
    expect(clock.id()).toBe("00000000-0000-4000-8000-000000000019");
    expect(clock.id()).toBe("00000000-0000-4000-8000-000000000020");
    expect(rowAt(1)).toBe("2026-11-25T00:00:00.001Z");
    expect(rowId(4)).toBe("00000000-0000-4000-8000-000000000004");
    expect(sessionId(4)).toBe("01a21000-8804-7000-8000-000000000004");
    expect(G).toBe("fc0ed2e59d4b");
  });

  test.each([
    {
      mode: "before",
      rule: { operation: "write", fail: "before" },
      message: "Synthetic ledger write failure before landing.",
      lines: 1,
      ending: "\n",
    },
    {
      mode: "after",
      rule: { operation: "write", fail: "after" },
      message: "Synthetic ledger write failure after landing.",
      lines: 2,
      ending: "\n",
    },
    {
      mode: "short",
      rule: { operation: "write", shortBy: 1 },
      message: "The feedback ledger took only part of a write.",
      lines: 2,
      ending: "}",
    },
  ] as const)(
    "distinguishes a $mode write fault from an acknowledged write",
    async ({ rule, message, lines, ending }) => {
      const ledger = await createLedger();
      await ledger.writeRows([signal(1, "anchor")]);
      const fault = ledgerFaults(ledger.file, [rule]);
      const unrelated = await createLedger();
      await writeEvent(unrelated.file, signal(3, "other ledger"));
      expect(fault.count("write")).toBe(0);
      await expect(writeEvent(ledger.file, signal(2, "target"))).rejects.toThrow(message);
      fault.restore();
      expect(fault.count("write")).toBe(1);
      const raw = await ledger.readRaw();
      expect(raw.endsWith(ending)).toBe(true);
      expect(raw.trimEnd().split("\n")).toHaveLength(lines);
    },
  );

  test("holds a write across an observed tail sample and releases it explicitly", async () => {
    const ledger = await createLedger();
    await ledger.writeRaw("{");
    const tailPositions: Array<unknown> = [];
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "tail",
        before: async ({ args }) => {
          tailPositions.push(args[3]);
          await appendFile(ledger.file, "x\n");
        },
      },
      { operation: "write", hold: true },
    ]);
    const tail = fault.rule(0);
    const held = fault.rule(1);
    expect.assertions(5);
    const work = appendEvent(
      ledger.file,
      { type: "calls", session: "held", tools: {} },
      createClock(),
    );
    await expect(tail.reached).resolves.toMatchObject({ occurrence: 1, operation: "tail" });
    await expect(held.reached).resolves.toMatchObject({ occurrence: 1, operation: "write" });
    await expect(ledger.readRaw()).resolves.toBe("{x\n");
    held.release();
    await work;
    fault.restore();
    expect(tailPositions).toStrictEqual([0]);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 1,
      events: [{ type: "calls", session: "held" }],
    });
  });

  test("can inject actions before rename and read and after listing a ledger directory", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([signal(1, "anchor")]);
    const observed: Array<string> = [];
    const fault = ledgerFaults(ledger.file, [
      {
        operation: "rename",
        before: () => {
          observed.push("rename");
        },
      },
      {
        operation: "list",
        after: () => {
          observed.push("list");
        },
      },
      {
        operation: "read",
        before: () => {
          observed.push("read");
        },
      },
      {
        operation: "sync",
        after: () => {
          observed.push("sync");
        },
      },
    ]);
    await compactLedger(ledger.file, new Date(COMPACT_TIME), true);
    fault.restore();
    expect(observed).toStrictEqual(["rename", "list", "read", "sync"]);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [{ session: "anchor" }],
    });
  });

  test("follows the chosen handle when its path moves and fails on an unspent fault", async () => {
    const ledger = await createLedger();
    await ledger.writeRows([signal(1, "anchor")]);
    const moved = `${ledger.file}.moved`;
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", before: async () => rename(ledger.file, moved) },
      { operation: "write", nth: 3 },
    ]);
    await writeEvent(ledger.file, signal(2, "target"));
    expect(() => {
      fault.restore();
    }).toThrow("Ledger faults not reached: write #3 (0/1).");
    expect(fault.count("write")).toBe(2);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [{ session: "target" }],
    });
  });
});
