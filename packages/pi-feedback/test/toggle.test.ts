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

describe("/feedback triage", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-triage-cmd-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const withTriage = (calls: Array<string | undefined>, code: number, run?: Promise<void>) => {
    const pi = fakePi(PACKAGES, root);
    registerFeedback(pi.pi, {
      ledger: ledgerPath(root),
      packagesDir: PACKAGES,
      ownPackages: ["pi-feedback"],
      agentDir: root,
      home: root,
      piVersion: "1.10.0",
      clock: fakeClock(),
      triage: async (model) => {
        calls.push(model);
        await run;

        return { code, text: `Triage fc0ed2e59d4b: ${code === 0 ? "recorded" : "gates-failed"}` };
      },
    });
    pi.start("startup");

    return pi;
  };

  test("runs triage with the current model and records no user report", async () => {
    const calls: Array<string | undefined> = [];
    const pi = withTriage(calls, 0);

    await pi.command(" triage ");

    expect(calls).toStrictEqual(["claude/claude-opus-5-5"]);
    await expect(readLedger(ledgerPath(root))).resolves.toStrictEqual({ events: [], skipped: 0 });
    expect(pi.notifications).toStrictEqual([
      {
        message: "Triaging the top ready group with claude/claude-opus-5-5.",
        level: "info",
      },
      { message: "Triage fc0ed2e59d4b: recorded", level: "info" },
    ]);
  });

  test("warns when the triage run fails, and a longer reason is still a user report", async () => {
    const calls: Array<string | undefined> = [];
    const pi = withTriage(calls, 1);

    await pi.command("triage");
    await pi.command("triage is broken");

    expect(calls).toHaveLength(1);
    expect(pi.notifications[1]).toStrictEqual({
      message: "Triage fc0ed2e59d4b: gates-failed",
      level: "warning",
    });
    const { events } = await readLedger(ledgerPath(root));
    expect(events).toMatchObject([{ type: "user", reason: "triage is broken" }]);
  });

  test("a triage result cannot notify after shutdown starts", async () => {
    const child = Promise.withResolvers<undefined>();
    const pi = withTriage([], 1, child.promise);
    const running = pi.command("triage");
    expect(pi.notifications).toHaveLength(1);
    const shutdown = pi.shutdown();
    child.resolve(undefined);
    await Promise.all([running, shutdown]);
    expect(pi.notifications).toHaveLength(1);
  });

  test("completes triage alongside on and off", () => {
    const pi = withTriage([], 0);

    expect(pi.completions("")).toStrictEqual(["on", "off", "triage"]);
    expect(pi.completions("t")).toStrictEqual(["triage"]);
  });
});
