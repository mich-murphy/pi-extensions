import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, assert, beforeEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { sanitizeBashToolResult } from "../../pi-claude/output-safety.ts";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams, FeedbackRegistration } from "../feedback.ts";
import { groupId, reportFingerprint } from "../fingerprint.ts";
import { ledgerPath, parseLedger, readLedger } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_NOTE_TYPE, FEEDBACK_TOOL } from "./names.ts";
import { faultNextWrites, withFeedback } from "./property-fixture.ts";

const PACKAGES = "/repo/packages";
const SOL = { provider: "openai", id: "gpt-6.2-sol" };

function bashOutput(output: string, exitCode: number) {
  return { output, exit_code: exitCode, truncated: false, wall_time_seconds: 0.2 };
}

async function ledgerEvents(file: string) {
  const read = await readLedger(file);

  return read.events;
}

const params: FeedbackParams = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path changed between turns",
  expected: "One scratch path per session",
  actual: "ENOENT on a path from an earlier turn",
  impact: "slowed",
};

describe("harness feedback extension", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  function register(target: ReturnType<typeof fakePi>) {
    registerFeedback(target.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback", "pi-skills"],
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.6.0",
      clock: fakeClock(),
    });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-ext-"));
    ledger = ledgerPath(root);
    pi = fakePi(PACKAGES);
    register(pi);
  });

  afterEach(() => {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  test("fits Pi's extension API", () => {
    expectTypeOf<ExtensionAPI>().toExtend<FeedbackRegistration>();
  });

  test("flushes counts once on shutdown without agent_end", async () => {
    await pi.end("read", false, "OK");
    await pi.shutdown();

    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "calls", session: "session-a", tools: { read: { calls: 1, failures: 0 } } },
    ]);
  });

  test.each([1, 2])("retries calls on shutdown after %i landed write faults", async (faults) => {
    await pi.end("read", false, "OK");
    const restore = await faultNextWrites("landed", faults);
    try {
      await pi.runEnd();
      await pi.command("on");
      await pi.shutdown();
    } finally {
      restore();
    }

    const { events } = parseLedger(readFileSync(ledger, "utf8"));
    const [first] = events;
    expect(events).toHaveLength(faults + 1);
    expect(events).toStrictEqual(Array.from({ length: faults + 1 }, () => first));
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "calls", session: "session-a", tools: { read: { calls: 1, failures: 0 } } },
    ]);
    expect(pi.notifications.at(-1)?.message).toContain(
      "1 tool-call count batch could not be confirmed",
    );
  });

  test("reports unwritten calls after two shutdown attempts", async () => {
    const warn = vi.fn<(text: string) => void>();
    await withFeedback(
      async ({ pi: target, ledger: file }) => {
        await target.end("read", false, "OK");
        const restore = await faultNextWrites("lost", 2);
        let injected: number;
        try {
          await target.shutdown();
          expect(warn.mock.calls.map(([text]) => text)).toStrictEqual([
            expect.stringContaining("1 tool-call count batch could not be confirmed"),
          ]);
          await expect(ledgerEvents(file)).resolves.toStrictEqual([]);
        } finally {
          injected = restore();
        }
        expect(injected).toBe(2);
      },
      { writeWarning: warn },
    );
  });

  test("registers an active tool that names itself in its guidelines", () => {
    const [tool] = pi.tools;
    expect(tool?.name).toBe(FEEDBACK_TOOL);
    expect(pi.active()).toContain(FEEDBACK_TOOL);

    const unnamed = pi.tools
      .flatMap((registered) => registered.promptGuidelines)
      .filter((guideline) => !guideline.includes(FEEDBACK_TOOL));

    expect(unnamed).toStrictEqual([]);
  });

  test("records a report with its owner, context and a session note", async () => {
    const result = await pi.call({ ...params, workaround: "Re-created the file" });
    const group = groupId("pi-claude", reportFingerprint("pi-claude", "pi-claude", "workaround"));
    expect(result.details).toStrictEqual({ status: "recorded", group, owner: "pi-claude" });
    expect(result.isError).toBeUndefined();
    const { events } = await readLedger(ledger);
    expect(events).toMatchObject([
      {
        type: "report",
        session: "session-a",
        parentOrSelf: "session-a",
        owner: "pi-claude",
        workaround: "Re-created the file",
        model: "claude/claude-opus",
        piVersion: "1.6.0",
      },
    ]);
    expect(pi.notes).toStrictEqual([
      {
        customType: FEEDBACK_NOTE_TYPE,
        data: { group, owner: "pi-claude", summary: params.summary },
      },
    ]);
  });

  test.each([
    "/private/renamed-session.jsonl",
    "/private/other_file.jsonl",
    "/private/2026-12-01T04-12-21-030Z_sk-ant-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jsonl",
    "not-a-uuid",
    "",
  ])("keeps recording but omits an unrecognised or unsafe parent: %s", async (parentSession) => {
    pi.sessionManager.newSession({ id: "child", parentSession });
    await expect(pi.call(params)).resolves.toMatchObject({ details: { status: "recorded" } });
    const events = await ledgerEvents(ledger);
    expect(events).toHaveLength(1);
    expect(events[0]).not.toHaveProperty("parentOrSelf");
  });

  test.each([
    ["an extension package in this repository", "pi-skills", "pi-skills"],
    ["Pi", "pi", "unattributed"],
    ["instructions", "instructions", "unattributed"],
    ["the environment", "environment", "unattributed"],
  ])("attributes %s", async (_name, area, owner) => {
    const result = await pi.call({ ...params, area });
    expect(result.details).toMatchObject({ status: "recorded", owner });
  });

  test.each([
    [
      "a grep source line quoting the safety instructions",
      'src.ts:42: "Bash output safety: use metadata."\ngrep: missing.ts: No such file or directory',
      2,
      "unattributed",
    ],
    [
      "an assertion quoting quarantine wording",
      'AssertionError: expected "binary-like bash output quarantined by pi-claude"',
      1,
      "unattributed",
    ],
    [
      "a genuine Claude scratch path error",
      "ls: cannot open directory '/tmp/claude-1/project/scratchpad/locked': Permission denied",
      2,
      "pi-claude",
    ],
    [
      "a missing file in a Claude scratchpad",
      "ls: cannot access '/tmp/claude-1/project/scratchpad/missing': No such file or directory",
      2,
      "unattributed",
    ],
  ])("records Bash failure evidence on Sol: %s", async (_label, output, exitCode, owner) => {
    const error = `${output}\n\nCommand exited with code ${exitCode}`;
    await pi.emitEnd(
      {
        type: "tool_execution_end",
        toolCallId: "codemode/1",
        toolName: "bash",
        parentToolCallId: "codemode",
        result: {
          content: [{ type: "text", text: error }],
          structuredContent: bashOutput(output, exitCode),
        },
        isError: true,
      },
      SOL,
    );
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      {
        type: "signal",
        tool: "bash",
        error,
        model: "openai/gpt-6.2-sol",
        owner,
      },
    ]);
  });

  test("records a full quarantine notice printed by a failing Bash command as unattributed", async () => {
    const { content } = sanitizeBashToolResult([{ type: "text", text: "\u0000".repeat(4096) }]);
    const [notice] = content;
    assert(notice?.type === "text", "Expected a text quarantine notice");
    const error = `${notice.text}\n\nCommand exited with code 1`;
    await pi.emitEnd(
      {
        type: "tool_execution_end",
        toolCallId: "printed-notice",
        toolName: "bash",
        result: {
          content: [{ type: "text", text: error }],
          structuredContent: bashOutput(notice.text, 1),
        },
        isError: true,
      },
      SOL,
    );
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "signal", tool: "bash", error, owner: "unattributed" },
    ]);
  });

  test.each([
    [
      "binary output with structured status",
      `${"\u0000".repeat(4096)}\n\nCommand exited with code 1`,
      bashOutput("\u0000".repeat(4096), 1),
    ],
    [
      "base64 output with a trailing timeout status",
      `${"A".repeat(9000)}\n\nCommand timed out after 1 seconds`,
      undefined,
    ],
  ])("attributes a current pi-claude notice on Sol: %s", async (_label, text, structured) => {
    const { content, structuredContent } = sanitizeBashToolResult(
      [{ type: "text", text }],
      structured,
    );
    const [notice] = content;
    assert(notice?.type === "text", "Expected a text quarantine notice");
    expect(notice.text).toContain("quarantined by pi-claude");
    await pi.emitEnd(
      {
        type: "tool_execution_end",
        toolCallId: "quarantine",
        toolName: "bash",
        result: { content, structuredContent },
        isError: true,
      },
      SOL,
    );
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "signal", tool: "bash", owner: "pi-claude", model: "openai/gpt-6.2-sol" },
    ]);
  });

  test("attributes a report describing a quarantine without a full notice", async () => {
    const actual = "Bash output quarantine hid the diagnostics needed to fix the test.";
    await expect(
      pi.call({ ...params, area: "pi", component: "bash", actual }),
    ).resolves.toMatchObject({
      details: { status: "recorded", owner: "pi-claude" },
    });
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "report", owner: "pi-claude", actual },
    ]);
  });

  test("keeps the batch while its tool results arrive", async () => {
    const scratch = "/tmp/claude-1/-home-u-dev-x/0a1b/scratchpad";
    pi.batch([
      { id: "b1", name: "bash", args: { command: `mkdir -p ${scratch}` } },
      { id: "r1", name: "read", args: { path: `${scratch}/a.png` } },
    ]);
    pi.toolResult("b1");
    await pi.end("read", true, `ENOENT: '${scratch}/a.png'`, "r1");
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([{ cause: "parallel-batch" }]);
  });

  test("forgets the batch when a reply has no tool calls", async () => {
    const scratch = "/tmp/claude-1/-home-u-dev-x/0a1b/scratchpad";
    pi.batch([
      { id: "b1", name: "bash", args: { command: `mkdir -p ${scratch}` } },
      { id: "r1", name: "read", args: { path: `${scratch}/a.png` } },
    ]);
    pi.batch([]);
    await pi.end("read", true, `ENOENT: '${scratch}/a.png'`, "r1");
    const events = await ledgerEvents(ledger);
    expect(events[0]).not.toHaveProperty("cause");
  });

  test("/feedback off hides the tool, stops recording and names the ledger", async () => {
    await pi.command("off");
    expect(pi.notifications).toStrictEqual([
      { message: `Harness feedback is off for this session. Ledger: ${ledger}.`, level: "info" },
    ]);
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);
    await pi.end("read", true, "ENOENT");
    await expect(pi.call(params)).resolves.toMatchObject({ details: { status: "off" } });
    await expect(ledgerEvents(ledger)).resolves.toHaveLength(0);

    await pi.command("on");
    await pi.command("on");
    expect(pi.active().filter((name) => name === FEEDBACK_TOOL)).toHaveLength(1);
    await pi.end("read", true, "ENOENT");
    await expect(ledgerEvents(ledger)).resolves.toHaveLength(1);
  });

  test("renders a filed note and ignores malformed entries", () => {
    expect(
      pi.render(FEEDBACK_NOTE_TYPE, {
        group: "0123456789ab",
        owner: "pi-claude",
        summary: "Scratch",
      }),
    ).toBe("Harness feedback filed (pi-claude, 0123456789ab) Scratch");
    expect(pi.render(FEEDBACK_NOTE_TYPE, { group: 1 })).toBe("");
  });
});

describe("whether a named Pi path existed", () => {
  let root: string;
  let agentDir: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-feedback-path-")));
    agentDir = join(root, ".pi", "agent");
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    writeFileSync(join(agentDir, "sessions", "here.jsonl"), "");
    ledger = ledgerPath(join(root, "ledger"));
    pi = fakePi(PACKAGES, agentDir);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude"],
      agentDir,
      home: root,
      piVersion: "1.6.0",
      clock: fakeClock(),
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("checks a report's Pi path too", async () => {
    await pi.call({
      ...params,
      area: "pi",
      component: "read",
      actual: `EACCES: ~/.pi/agent/sessions/here.jsonl`,
    });
    await expect(ledgerEvents(ledger)).resolves.toMatchObject([
      { type: "report", evidence: "pi-path", pathExisted: true },
    ]);
  });
});

describe("tool result text", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-text-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    [
      { content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] },
      "a\nb",
    ],
    [{ content: [{ type: "text", text: 1 }, null, { type: "text", text: "valid" }] }, "valid"],
    [{ content: "not a list" }, ""],
  ])("records a failed call whose result is %j with error %j", async (result, expected) => {
    const ledger = ledgerPath(root);
    const target = fakePi(PACKAGES);
    registerFeedback(target.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback", "pi-skills"],
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.6.0",
      clock: fakeClock(),
    });
    await target.emitEnd({
      type: "tool_execution_end",
      toolCallId: "call-text",
      toolName: "read",
      result,
      isError: true,
    });

    const events = await ledgerEvents(ledger);
    const signals = events.filter((event) => event.type === "signal");
    expect(signals.map((event) => event.error)).toStrictEqual([expected]);
  });
});
