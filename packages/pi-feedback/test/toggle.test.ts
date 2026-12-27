import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams } from "../feedback.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";

const PACKAGES = "/repo/packages";
const BUILTINS = ["read", "bash"];
const WITH_TOOL = [...BUILTINS, FEEDBACK_TOOL];

const params: FeedbackParams = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Scratch path changed between turns",
  expected: "One scratch path per session",
  actual: "ENOENT on a path from an earlier turn",
  impact: "slowed",
};

function exchange(session: SessionManager, text: string): string {
  session.appendMessage({ role: "user", content: text, timestamp: 0 });

  return session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    api: "anthropic-messages",
    provider: "claude",
    model: "claude",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
  });
}

describe("/feedback for the whole session", () => {
  let root: string;
  let ledger: string;

  const registered = (session: SessionManager, excluded: ReadonlyArray<string> = []) => {
    const pi = fakePi(PACKAGES, root, session, excluded);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback"],
      agentDir: root,
      home: root,
      piVersion: "1.6.0",
      clock: fakeClock(),
    });

    return pi;
  };

  const signals = async () => {
    const { events } = await readLedger(ledger);

    return events.length;
  };

  const expectOff = async (pi: ReturnType<typeof registered>) => {
    const before = await signals();
    await pi.end("read", true, "ENOENT");
    await expect(pi.call(params)).resolves.toMatchObject({ details: { status: "off" } });
    await expect(signals()).resolves.toBe(before);
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);
  };

  const expectRecording = async (pi: ReturnType<typeof registered>) => {
    const before = await signals();
    await pi.end("read", true, "ENOENT");
    await expect(signals()).resolves.toBe(before + 1);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-toggle-"));
    ledger = ledgerPath(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    { next: "on", error: undefined, level: "info", text: "is on for this session" },
    {
      next: "off",
      error: new Error("disk full"),
      level: "warning",
      text: "could not be saved: disk full",
    },
  ])(
    "only the newer /feedback $next announces its outcome",
    async ({ next, error, level, text }) => {
      const session = SessionManager.inMemory("/repo");
      const pi = registered(session);
      const append = session.appendCustomEntry.bind(session);
      let nested: Promise<void> | undefined;
      vi.spyOn(session, "appendCustomEntry").mockImplementationOnce((type, data) => {
        const id = append(type, data);
        pi.failAppends(error);
        nested = pi.command(next);
        return id;
      });

      await pi.command("off");
      await nested;

      expect(pi.notifications).toHaveLength(1);
      expect(pi.notifications[0]?.level).toBe(level);
      expect(pi.notifications[0]?.message).toContain(text);
    },
  );

  test("stays off after /reload re-activates the tool", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    await registered(session).command("off");

    const reloaded = registered(session);
    reloaded.start("reload", WITH_TOOL);
    await expectOff(reloaded);
  });

  test("a saved off applies from the first tool failure, before session_start", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    await registered(session).command("off");
    await expectOff(registered(session));
  });

  test("a saved off hides the tool from the first run, before session_start", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    await registered(session).command("off");
    const reopened = registered(session);
    expect(reopened.active()).toContain(FEEDBACK_TOOL);
    reopened.runStart();
    expect(reopened.active()).not.toContain(FEEDBACK_TOOL);
  });

  test("a bare /feedback before session_start turns a saved off back on", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    await registered(session).command("off");
    const reopened = registered(session);
    await reopened.command("");
    await expectRecording(reopened);
    expect(reopened.active()).toContain(FEEDBACK_TOOL);
  });

  test("restoring off keeps a restored tool that registers later", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    await registered(session).command("off");

    const reopened = registered(session);
    reopened.start("resume", [...WITH_TOOL, "late_tool"]);
    await expectOff(reopened);
    expect(reopened.pending()).toStrictEqual(["late_tool"]);
    reopened.registerLate("late_tool");
    expect(reopened.active()).toContain("late_tool");
  });

  test("/feedback off keeps a restored tool that registers later", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    const pi = registered(session);
    pi.start("resume", [...WITH_TOOL, "late_tool"]);
    await pi.command("off");

    await expectOff(pi);
    pi.registerLate("late_tool");
    expect(pi.active()).toContain("late_tool");
  });

  test("/feedback on asks Pi to declare a tool its restored loadout left out", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    const pi = registered(session);
    pi.start("resume", [...BUILTINS, "late_tool"]);
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);

    await pi.command("on");
    await expectRecording(pi);
    expect(pi.active()).toContain(FEEDBACK_TOOL);
    pi.registerLate("late_tool");
    expect(pi.active()).toContain("late_tool");
  });

  test("/feedback on cannot declare a tool that Pi's filters keep unregistered", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    const pi = registered(session, [FEEDBACK_TOOL]);
    pi.start("startup", BUILTINS);
    await pi.command("off");
    await pi.command("on");

    await expectRecording(pi);
    expect(pi.active()).toStrictEqual(BUILTINS);
  });

  test.each([
    ["a fork", (points: { afterOff: string; tip: string }) => points.afterOff],
    ["a clone", (points: { afterOff: string; tip: string }) => points.tip],
  ])("%s of an off session records but keeps Pi's restored loadout", async (_name, at) => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    exchange(session, "first");
    await registered(session).command("off");
    const afterOff = exchange(session, "after off");
    const tip = exchange(session, "fork anchor");

    session.createBranchedSession(at({ afterOff, tip }));
    expect(session.getSessionId()).not.toBe("session-a");
    expect(session.getEntries().filter((entry) => entry.type === "custom")).toHaveLength(1);
    const forked = registered(session);
    const restoredUnderNegativeToolsModifier = BUILTINS;
    forked.start("fork", restoredUnderNegativeToolsModifier);
    await expectRecording(forked);
    expect(forked.active()).toStrictEqual(BUILTINS);
  });
});
