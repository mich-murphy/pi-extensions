import { appendFile, mkdir, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { buildSessionContext } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, test, vi } from "vitest";
import {
  createHost,
  createLedger,
  createSession,
  ledgerFaults,
  report,
  rowAt,
  rowId,
} from "./support/index.ts";

const params = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path changed between turns",
  expected: "One scratch path per session",
  actual: "ENOENT on a path from an earlier turn",
  impact: "slowed",
  workaround: "Re-created the file",
} as const;
const model = { provider: "claude", id: "claude-opus" };
const duplicate = {
  content: [{ type: "text", text: "Already recorded in this session; nothing new was written." }],
  details: { status: "duplicate" },
  structuredContent: { status: "duplicate" },
};

function record(summary: string, id: number, session = "session-a") {
  return {
    type: "report",
    id: rowId(id),
    at: rowAt(1),
    session,
    parentOrSelf: session,
    owner: "pi-claude",
    fingerprint: "pi-claude: pi-claude/workaround",
    kind: "workaround",
    area: "pi-claude",
    component: "pi-claude",
    summary,
    expected: "One scratch path per session",
    actual: "ENOENT on a path from an earlier turn",
    impact: "slowed",
    workaround: "Re-created the file",
  };
}

function notes(host: ReturnType<typeof createHost>) {
  return host
    .session()
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === "feedback-report" ? [entry.data] : [],
    );
}

function parentHeader(value: string | number) {
  const header: { parentSession?: string } = {};
  Object.defineProperty(header, "parentSession", { value, enumerable: true });
  return header;
}

describe("Model reports and file faults", () => {
  test("registers one writable feedback tool and tells the model when to use it", async () => {
    const host = createHost(await createLedger());
    expect(host.active()).toStrictEqual(["read", "bash", "harness_feedback"]);
    expect(host.registrations).toMatchObject([
      {
        name: "harness_feedback",
        label: "Harness feedback",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
        promptGuidelines: [
          "Call harness_feedback when a Pi tool, extension, skill or instruction gets in your way, even if you found a workaround, then carry on with the task.",
          "Do not use harness_feedback for bugs in the user's project or failures of outside services.",
        ],
      },
    ]);
    const definition = host.feedbackTool();
    expect(definition.description).toMatch(/harness.*not for bugs in the user's project/iu);
    expect(definition.promptSnippet).toMatch(/report.*pi.+tools/iu);
  });

  test("tells the model what evidence goes in the input and how to interpret the output", async () => {
    const host = createHost(await createLedger());
    const { parameters, outputSchema } = host.feedbackTool();
    for (const [name, meaning] of [
      ["kind", /went wrong/iu],
      ["area", /pi.*built-in.*mcp:<server>.*instructions.*environment/iu],
      ["component", /specific tool.*command/iu],
      ["summary", /one line/iu],
      ["expected", /expected to happen/iu],
      ["actual", /error.*output/iu],
      ["workaround", /did instead/iu],
      ["impact", /stopped.*slowed/iu],
    ] as const) {
      expect(parameters).toHaveProperty(
        ["properties", name, "description"],
        expect.stringMatching(meaning),
      );
    }
    for (const [name, meaning] of [
      ["status", /happened.*report/iu],
      ["group", /group.*joined.*recorded/iu],
      ["owner", /owner.*recorded/iu],
    ] as const) {
      expect(outputSchema).toHaveProperty(
        ["properties", name, "description"],
        expect.stringMatching(meaning),
      );
    }
  });

  test("Pi validates every text boundary in code points, required fields, and closed choices", async () => {
    const host = createHost(await createLedger());
    host.registerTool({
      name: "claude_helper",
      sourceInfo: {
        path: `${host.dependencies.packagesDir}/pi-claude/index.ts`,
        source: "extension",
      },
    });
    await host.start();
    for (const [field, min, max] of [
      ["component", 1, 200],
      ["summary", 1, 200],
      ["actual", 1, 1000],
      ["expected", 0, 1000],
      ["workaround", 0, 1000],
    ] as const) {
      for (const unit of ["x", "🌱"]) {
        for (const length of [min, 1, max - 1, max]) {
          const args = { ...params, [field]: unit.repeat(length) };
          expect(host.validate(args)).toStrictEqual(args);
        }
        expect(() => host.validate({ ...params, [field]: unit.repeat(max + 1) })).toThrow(
          "Validation failed",
        );
      }
    }
    for (const field of ["component", "summary", "actual"] as const) {
      expect(() => host.validate({ ...params, [field]: "" })).toThrow("Validation failed");
    }
    for (const field of [
      "component",
      "summary",
      "actual",
      "expected",
      "kind",
      "impact",
      "area",
    ] as const) {
      const args = { ...params };
      Reflect.deleteProperty(args, field);
      expect(() => host.validate(args)).toThrow("Validation failed");
    }
    const withoutWorkaround = { ...params };
    Reflect.deleteProperty(withoutWorkaround, "workaround");
    expect(host.validate(withoutWorkaround)).toStrictEqual(withoutWorkaround);
    for (const kind of [
      "tool_error",
      "confusing_instruction",
      "missing_capability",
      "unexpected_behavior",
      "workaround",
    ]) {
      expect(host.validate({ ...params, kind })).toStrictEqual({ ...params, kind });
    }
    for (const impact of ["slowed", "blocked"]) {
      expect(host.validate({ ...params, impact })).toStrictEqual({ ...params, impact });
    }
    for (const field of ["kind", "impact"]) {
      expect(() => host.validate({ ...params, [field]: "not-a-choice" })).toThrow(
        "Validation failed",
      );
    }
  });

  test("acknowledges a stamped report only after writing it, then saves one private note", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model, dependencies: { piVersion: "1.6.0" } });
    const expected = {
      ...record("Scratch path changed between turns", 1),
      model: "claude/claude-opus",
      piVersion: "1.6.0",
    };
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true }]);
    const work = host.submit(params);
    const settled = vi.fn<() => void>();
    void work.then(settled, settled);
    await fault.rule(0).reached;
    expect(host.session().getEntries()).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
    expect(settled).not.toHaveBeenCalled();
    fault.rule(0).release();
    const details = { status: "recorded", group: "7d9e3a368f94", owner: "pi-claude" };
    await expect(work).resolves.toStrictEqual({
      details,
      structuredContent: details,
      content: [
        {
          type: "text",
          text: "Recorded in group 7d9e3a368f94 (owner pi-claude). Carry on with the task.",
        },
      ],
    });
    expect(settled).toHaveBeenCalledTimes(1);
    fault.restore();
    await expect(ledger.read()).resolves.toStrictEqual({ events: [expected], skipped: 0 });
    expect(host.session().getEntries()).toMatchObject([
      {
        type: "custom",
        customType: "feedback-report",
        data: {
          group: "7d9e3a368f94",
          owner: "pi-claude",
          summary: "Scratch path changed between turns",
        },
      },
    ]);
    expect(buildSessionContext(host.session().getEntries()).messages).toStrictEqual([]);
    const render = host.renderers.get("feedback-report");
    const renderOptions = { expanded: false, keyText: () => "", keyHint: () => "" };
    const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
    expect(
      render?.(
        { data: { owner: "pi-claude", group: "0123456789ab", summary: "Scratch" } },
        renderOptions,
        theme,
      )
        ?.render(120)
        .map((line) => line.trimEnd()),
    ).toStrictEqual([
      " <accent>Harness feedback filed</accent> <muted>(pi-claude, 0123456789ab)</muted> Scratch",
    ]);
    expect(render?.({ data: { group: 1 } }, renderOptions, theme)).toBeUndefined();
    const schema = host.feedbackTool().outputSchema;
    for (const status of ["recorded", "duplicate", "off", "failed"]) {
      expect(Value.Check(schema, { status })).toBe(true);
    }
    expect(Value.Check(schema, details)).toBe(true);
    for (const bad of [
      {},
      { status: "lost" },
      { status: "recorded", group: 1 },
      { status: "recorded", owner: null },
    ]) {
      expect(Value.Check(schema, bad)).toBe(false);
    }
  });

  const uuid = "01a1e335-0775-7abc-8123-000000000001";
  const filename = `2026-12-01T04-12-21-030Z_${uuid}.jsonl`;
  const location = "synthetic-parent-location";

  test.each([
    { label: "matching header without parent", header: {}, parent: { parentOrSelf: "child-1" } },
    { label: "bare UUID", header: { parentSession: uuid }, parent: { parentOrSelf: uuid } },
    ...["/", "\\", "/\\"].map((separator) => ({
      label: `filename with ${separator} separator`,
      header: { parentSession: `${location}${separator}${filename}` },
      parent: { parentOrSelf: uuid },
    })),
    { label: "missing header", header: null, parent: {} },
    { label: "mismatched header", header: { id: "old-session", parentSession: uuid }, parent: {} },
    ...(
      [
        ["extra filename suffix", `${location}/${filename}.extra`],
        ["extra filename prefix", `${location}/prefix-${filename}`],
        ["extra UUID prefix", `prefix-${uuid}`],
        ["extra UUID suffix", `${uuid}-suffix`],
        ["UUID followed by newline", `${uuid}\n`],
        ["renamed file", "/private/renamed-session.jsonl"],
        ["other file", "/private/other_file.jsonl"],
        [
          "secret-shaped file ID",
          "/private/2026-12-01T04-12-21-030Z_sk-ant-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jsonl",
        ],
        ["non-UUID string", "not-a-uuid"],
        ["empty ID", ""],
        ["non-string ID", 42],
      ] as const
    ).map(([label, parentSession]) => ({
      label: `invalid ${label}`,
      header: parentHeader(parentSession),
      parent: {},
    })),
  ])("stores safe lineage for $label without exposing its location", async ({ header, parent }) => {
    const ledger = await createLedger();
    const host = createHost(ledger, { session: createSession("child-1", { header }) });
    const { workaround, ...rest } = params;
    expect(workaround).toBe("Re-created the file");
    await host.submit(rest);
    await host.failure("read", "read-1", "ENOENT");
    await host.command("the read failed");
    await host.endRun();
    const {
      parentOrSelf: self,
      workaround: prior,
      ...expectedReport
    } = record("Scratch path changed between turns", 1, "child-1");
    expect([self, prior]).toStrictEqual(["child-1", "Re-created the file"]);
    const stamp = { at: rowAt(1), session: "child-1", piVersion: "1.10.0", ...parent };
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        { ...expectedReport, ...stamp },
        {
          ...stamp,
          type: "signal",
          id: rowId(2),
          owner: "unattributed",
          fingerprint: "read: ENOENT",
          tool: "read",
          error: "ENOENT",
          toolCallId: "read-1",
        },
        {
          ...stamp,
          type: "user",
          id: rowId(3),
          owner: "unattributed",
          fingerprint: "user/the read failed",
          reason: "the read failed",
          toolCallIds: ["read-1"],
        },
        { ...stamp, type: "calls", id: rowId(4), tools: { read: { calls: 1, failures: 1 } } },
      ],
    });
    await expect(ledger.readRaw()).resolves.not.toMatch(
      /synthetic-parent-location|\/private\/|sk-ant-/u,
    );
  });

  test.each([
    ["a", "ab"],
    ["ab", "a"],
  ] as const)(
    "records a sixth distinct report in %s and accepts the same report in %s",
    async (original, freshId) => {
      const ledger = await createLedger();
      const host = createHost(ledger, { session: createSession(original) });
      for (const summary of ["one", "two", "three", "four", "five", "six"]) {
        await expect(host.submit({ ...params, summary })).resolves.toMatchObject({
          details: { status: "recorded" },
        });
      }
      const saved = await ledger.readRaw();
      await expect(host.submit({ ...params, summary: " ONE " })).resolves.toStrictEqual(duplicate);
      await expect(ledger.readRaw()).resolves.toBe(saved);
      expect(notes(host)).toHaveLength(6);
      const fresh = createHost(ledger, { session: createSession(freshId) });
      await expect(fresh.submit({ ...params, summary: "six" })).resolves.toMatchObject({
        details: { status: "recorded" },
      });
      expect(notes(fresh)).toStrictEqual([
        { group: "7d9e3a368f94", owner: "pi-claude", summary: "six" },
      ]);
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(events).toMatchObject([
        { session: original, summary: "one" },
        { session: original, summary: "two" },
        { session: original, summary: "three" },
        { session: original, summary: "four" },
        { session: original, summary: "five" },
        { session: original, summary: "six" },
        { session: freshId, summary: "six" },
      ]);
    },
  );

  test("serializes overlapping normalized duplicates and does not reserve a failed fifth report across switches", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const original = host.session();
    const pending = host.submit({ ...params, summary: "Issue 0" });
    const overlap = host.submit({ ...params, summary: "  ISSUE 0   " });
    await expect(pending).resolves.toMatchObject({ details: { status: "recorded" } });
    await expect(overlap).resolves.toStrictEqual(duplicate);
    for (const summary of ["Issue 1", "Issue 2", "Issue 3"]) {
      await expect(host.submit({ ...params, summary })).resolves.toMatchObject({
        details: { status: "recorded" },
      });
    }
    const before = await ledger.readRaw();
    const fault = ledgerFaults(ledger.file, [{ operation: "write", fail: "before" }]);
    const fifth = { ...params, summary: "Issue 4" };
    await expect(host.submit(fifth)).resolves.toMatchObject({ details: { status: "failed" } });
    fault.restore();
    expect(notes(host)).toHaveLength(4);
    await expect(ledger.readRaw()).resolves.toBe(before);
    await host.command("off");
    await expect(host.submit(fifth)).resolves.toMatchObject({ details: { status: "off" } });
    const other = createSession("session-b");
    await host.switchSession(other);
    await expect(host.submit({ ...params, summary: "Issue 0" })).resolves.toMatchObject({
      details: { status: "recorded" },
    });
    await host.switchSession(original);
    await expect(host.submit(fifth)).resolves.toMatchObject({ details: { status: "off" } });
    await host.command("on");
    await expect(host.submit(fifth)).resolves.toMatchObject({ details: { status: "recorded" } });
    await expect(
      host.submit({ ...params, summary: " Issue 0 ", component: " PI-CLAUDE " }),
    ).resolves.toStrictEqual(duplicate);
    await expect(
      host.submit({ ...params, summary: "Issue 0", kind: "tool_error" }),
    ).resolves.toMatchObject({ details: { status: "recorded" } });
    expect(notes(host)).toHaveLength(6);
    expect(other.getEntries()).toMatchObject([
      { type: "custom", customType: "feedback-report", data: { summary: "Issue 0" } },
    ]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { session: "session-a", summary: "Issue 0", fingerprint: "pi-claude: pi-claude/workaround" },
      { session: "session-a", summary: "Issue 1" },
      { session: "session-a", summary: "Issue 2" },
      { session: "session-a", summary: "Issue 3" },
      { session: "session-b", summary: "Issue 0" },
      { session: "session-a", summary: "Issue 4" },
      { session: "session-a", summary: "Issue 0", fingerprint: "pi-claude: pi-claude/tool_error" },
    ]);
  });

  test("keeps distinct Unicode reports even when their uppercase summaries would collide", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await expect(host.submit({ ...params, summary: "Straße is missing" })).resolves.toMatchObject({
      details: { status: "recorded" },
    });
    await expect(host.submit({ ...params, summary: "STRASSE is missing" })).resolves.toMatchObject({
      details: { status: "recorded" },
    });
    await expect(ledger.read()).resolves.toMatchObject({
      events: [{ summary: "Straße is missing" }, { summary: "STRASSE is missing" }],
      skipped: 0,
    });
  });

  test("two warmed registrations and a reopened one see newly saved keys, not local history", async () => {
    const ledger = await createLedger();
    const a = createHost(ledger);
    const b = createHost(ledger);
    await a.submit({ ...params, summary: "First registration report" });
    await b.submit({ ...params, summary: "Second registration report" });
    await a.submit(params);
    await expect(b.submit(params)).resolves.toStrictEqual(duplicate);
    const restarted = createHost(ledger, { session: createSession("session-a") });
    await restarted.start("resume");
    await expect(restarted.submit(params)).resolves.toStrictEqual(duplicate);
    expect(notes(a)).toHaveLength(2);
    expect(notes(b)).toHaveLength(1);
    expect(notes(restarted)).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [
        { ...record("First registration report", 1), piVersion: "1.10.0" },
        { ...record("Second registration report", 2), piVersion: "1.10.0" },
        { ...record("Scratch path changed between turns", 3), piVersion: "1.10.0" },
      ],
    });
  });

  test("detects an external append and retains the accepting session after its context expires", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.submit({ ...params, summary: "one" });
    await appendFile(
      ledger.file,
      `${JSON.stringify(
        report(99, "session-a", {
          summary: "two",
          area: "pi-claude",
          fingerprint: "pi-claude: pi-claude/workaround",
        }),
      )}\n`,
    );
    const saved = await ledger.readRaw();
    await expect(host.submit({ ...params, summary: " TWO " })).resolves.toStrictEqual(duplicate);
    await expect(ledger.readRaw()).resolves.toBe(saved);
    expect(notes(host)).toHaveLength(1);
    const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true }]);
    const first = host.submit({ ...params, summary: "three" });
    await fault.rule(0).reached;
    const acceptingSession = Proxy.revocable(host.session(), {});
    const second = host
      .feedbackTool()
      .execute("queued-report", { ...params, summary: "four" }, undefined, undefined, {
        model: undefined,
        sessionManager: acceptingSession.proxy,
      });
    await host.switchSession(createSession("session-b"));
    acceptingSession.revoke();
    fault.rule(0).release();
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { details: { status: "recorded" } },
      { details: { status: "recorded" } },
    ]);
    fault.restore();
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { session: "session-a", summary: "one" },
      { session: "session-a", summary: "two" },
      { session: "session-a", summary: "three" },
      { session: "session-a", summary: "four" },
    ]);
    expect(events.at(-1)).toStrictEqual({ ...record("four", 3), piVersion: "1.10.0" });
  });

  test("preserves a non-Error I/O failure in both filing routes", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const fail = vi.fn<() => Promise<void>>().mockRejectedValue("synthetic write refusal");
    const fault = ledgerFaults(ledger.file, [{ operation: "write", times: 2, before: fail }]);
    await expect(host.submit(params)).resolves.toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Could not record the feedback: synthetic write refusal" }],
      details: { status: "failed" },
    });
    await host.command("cannot file a report");
    expect(host.notices).toStrictEqual([
      { level: "warning", text: "Could not record the feedback: synthetic write refusal" },
    ]);
    fault.restore();
    expect(notes(host)).toStrictEqual([]);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("an unwritable ledger does not reserve a report and a saved duplicate never appends", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await ledger.writeRaw("");
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", fail: "before", error: new Error("read-only ledger") },
    ]);
    await expect(host.submit(params)).resolves.toStrictEqual({
      content: [{ type: "text", text: "Could not record the feedback: read-only ledger" }],
      details: { status: "failed" },
      structuredContent: { status: "failed" },
      isError: true,
    });
    expect(notes(host)).toStrictEqual([]);
    await expect(ledger.readRaw()).resolves.toBe("");
    await expect(host.submit(params)).resolves.toMatchObject({ details: { status: "recorded" } });
    await expect(host.submit(params)).resolves.toStrictEqual(duplicate);
    expect(fault.count("write")).toBe(2);
    fault.restore();
    expect(notes(host)).toHaveLength(1);
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 0,
      events: [{ ...record("Scratch path changed between turns", 2), piVersion: "1.10.0" }],
    });
  });

  test("a ledger path that is a directory rejects both filing routes and both recover", async () => {
    const ledger = await createLedger();
    await mkdir(dirname(ledger.file), { recursive: true });
    await mkdir(ledger.file);
    const host = createHost(ledger);
    const failed = await host.submit(params);
    expect(failed).toMatchObject({
      details: { status: "failed" },
      structuredContent: { status: "failed" },
      isError: true,
    });
    expect(failed.content).toHaveLength(1);
    expect(failed.content[0]?.type).toBe("text");
    expect(failed.content[0]?.text).toMatch(/^Could not record the feedback: EISDIR:/u);
    await host.command("cannot be saved");
    expect(host.notices).toHaveLength(1);
    expect(host.notices[0]?.level).toBe("warning");
    expect(host.notices[0]?.text).toMatch(/^Could not record the feedback: EISDIR:/u);
    expect(notes(host)).toStrictEqual([]);
    await rmdir(ledger.file);
    await expect(host.submit(params)).resolves.toMatchObject({ details: { status: "recorded" } });
    await host.command("cannot be saved");
    expect(host.notices.at(-1)).toMatchObject({
      level: "info",
      text: "Feedback recorded in group 2f436eb657f2. No failed tool calls in this run to link it to.",
    });
    expect(notes(host)).toHaveLength(2);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "report", summary: "Scratch path changed between turns" },
      { type: "user", reason: "cannot be saved" },
    ]);
  });

  test("a lost session note leaves a saved redacted report and no duplicate or backfilled note", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    host.hooks.beforeEntry = () => {
      throw new Error("synthetic note fault");
    };
    const secret = { ...params, component: "password=Z", summary: "Rejected password=Z" };
    await expect(host.submit(secret)).resolves.toMatchObject({ details: { status: "recorded" } });
    delete host.hooks.beforeEntry;
    await expect(host.submit(secret)).resolves.toStrictEqual(duplicate);
    expect(notes(host)).toStrictEqual([]);
    await host.command("on");
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: `Harness feedback is on for this session. Ledger: ${ledger.file}. 1 feedback notes could not be added to the session.`,
      },
    ]);
    const reopened = host.reopen();
    await reopened.start("reload");
    await expect(reopened.submit(secret)).resolves.toStrictEqual(duplicate);
    expect(notes(reopened)).toStrictEqual([]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      {
        type: "report",
        component: "password=<secret>",
        summary: "Rejected password=<secret>",
        fingerprint: "pi-claude: password=<secret>",
      },
    ]);
    await expect(ledger.readRaw()).resolves.not.toContain("password=Z");
    const saved = await host.submit({
      ...params,
      summary: "Rejected password=Y",
      component: "other",
    });
    expect(saved.details.status).toBe("recorded");
    expect(notes(host)).toStrictEqual([
      {
        group: "e5618eefcccf",
        owner: "pi-claude",
        summary: "Rejected password=<secret>",
      },
    ]);
  });

  test("acknowledges the linked group when a session ID is cleaned for the ledger", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { session: createSession("password=synthetic-only") });
    await host.failure("read", "read-1", "ENOENT");
    await host.command("the read failed");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { type: "signal", session: "password=<secret>", toolCallId: "read-1" },
      { type: "user", session: "password=<secret>", toolCallIds: ["read-1"] },
    ]);
    const output = await ledger.cli(["reports", "--json"]);
    expect(output).toMatchObject({ code: 0, stderr: "" });
    const expected = { linkedGroups: ["0a8f78059d57"] };
    expect(JSON.parse(output.stdout)).toMatchObject([expected]);
    expect(host.notices[0]?.text).toContain(
      "group 0a8f78059d57, with the failed tool calls of this run",
    );
  });

  test("acknowledges a user report's saved link with an oversized session ID", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { session: createSession("x".repeat(3000)) });
    await host.start();
    await host.failure("read", "read-1", "ENOENT");
    await host.command("the read failed");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    const saved = `${"x".repeat(1679)}…${"x".repeat(320)}`;
    expect(events).toMatchObject([
      { type: "signal", session: saved, toolCallId: "read-1" },
      { type: "user", session: saved, toolCallIds: ["read-1"] },
    ]);
    expect(host.notices[0]?.text).toBe(
      "Feedback recorded in group 0a8f78059d57, with the failed tool calls of this run.",
    );
  });

  test("returns the linked group to the model with an oversized session ID", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { session: createSession("x".repeat(3000)) });
    await host.start();
    await host.failure("read", "read-1", "ENOENT");
    const result = await host.dispatch({ ...params, area: "pi", component: "read" });
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    const saved = `${"x".repeat(1679)}…${"x".repeat(320)}`;
    expect(events).toMatchObject([
      { type: "signal", session: saved, toolCallId: "read-1" },
      { type: "report", session: saved, toolCallIds: ["read-1"] },
    ]);
    expect(result.structuredContent).toStrictEqual({
      status: "recorded",
      group: "0a8f78059d57",
      owner: "unattributed",
    });
    expect(result.content[0]?.text).toContain("Recorded in group 0a8f78059d57");
    expect(notes(host)).toMatchObject([{ group: "0a8f78059d57" }]);
  });

  test("does not link a user report to a failure with an unrecordable call ID", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.failure("read", "invalid call id", "ENOENT");
    await host.command("the read failed");
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([{ type: "signal" }, { type: "user" }]);
    expect(events[0]).not.toHaveProperty("toolCallId");
    expect(events[1]).not.toHaveProperty("toolCallIds");
    expect(host.notices[0]?.text).toContain("No failed tool calls in this run to link it to");
  });

  test("a failed user note does not undo the ledger acknowledgement", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    host.hooks.beforeEntry = () => {
      throw new Error("disk full");
    };
    await host.command("note fails");
    expect(notes(host)).toStrictEqual([]);
    expect(host.notices).toStrictEqual([
      {
        level: "info",
        text: "Feedback recorded in group 133c237689b4. No failed tool calls in this run to link it to.",
      },
    ]);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([{ type: "user", reason: "note fails" }]);
    delete host.hooks.beforeEntry;
    await host.command("on");
    expect(host.notices.at(-1)).toStrictEqual({
      level: "info",
      text: `Harness feedback is on for this session. Ledger: ${ledger.file}. 1 feedback notes could not be added to the session.`,
    });
  });

  test.each([
    ["lone brace", () => 1, ""],
    ["unterminated UTF-8 cut", (bytes: Buffer) => bytes.indexOf("🌱") + 2, ""],
    ["terminated UTF-8 cut", (bytes: Buffer) => bytes.indexOf("🌱") + 2, "\n"],
    ["unterminated last-field cut", (bytes: Buffer) => bytes.length - 2, ""],
    ["terminated last-field cut", (bytes: Buffer) => bytes.length - 2, "\n"],
  ] as const)("a fresh report survives a damaged predecessor: %s", async (_label, cut, ending) => {
    const ledger = await createLedger();
    const prior = createHost(ledger, { session: createSession("prefix") });
    await prior.submit({ ...params, summary: "Earlier report 🌱" });
    const bytes = Buffer.from(await ledger.readRaw());
    await appendFile(
      ledger.file,
      Buffer.concat([bytes.subarray(0, cut(bytes)), Buffer.from(ending)]),
    );
    const host = createHost(ledger, { session: createSession("next") });
    await expect(host.submit(params)).resolves.toMatchObject({ details: { status: "recorded" } });
    await expect(ledger.read()).resolves.toStrictEqual({
      skipped: 1,
      events: [
        { ...record("Earlier report 🌱", 1, "prefix"), piVersion: "1.10.0" },
        { ...record("Scratch path changed between turns", 2, "next"), piVersion: "1.10.0" },
      ],
    });
    expect(notes(host)).toHaveLength(1);
    const reopened = host.reopen();
    await reopened.start("resume");
    await expect(reopened.submit(params)).resolves.toStrictEqual(duplicate);
    expect(notes(reopened)).toHaveLength(1);
  });

  test.each([
    { fail: "before", expected: [] },
    { fail: "after", expected: [{ type: "user", reason: "late complaint" }] },
  ] as const)(
    "an accepted user report whose write fails $fail landing does not notify after teardown",
    async ({ fail, expected }) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      const fault = ledgerFaults(ledger.file, [{ operation: "write", hold: true, fail }]);
      const inFlight = host.command("late complaint");
      await fault.rule(0).reached;
      await host.shutdown();
      fault.rule(0).release();
      await inFlight;
      fault.restore();
      expect(host.notices).toStrictEqual([]);
      expect(notes(host)).toStrictEqual([]);
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(events).toMatchObject(expected);
    },
  );
});
