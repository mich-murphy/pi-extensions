import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { openSubagents } from "../classifier-input";
import { negative, OPUS, positive } from "./support/classifier";
import { assistant } from "./support/messages";
import { EPOCH, FINISHED, NUDGE, PROBE, sessionWith, UNFINISHED } from "./support/session";

function editOnSettle(
  target: "stop" | "toolResult",
  replacement: { content: string } | null,
): ExtensionFactory {
  return (pi) => {
    pi.on("agent_before_settle", (_event, ctx) => {
      const row = ctx.sessionManager
        .getBranch()
        .findLast(
          (entry) =>
            entry.type === "message" &&
            (target === "stop"
              ? entry.message.role === "assistant" && entry.message.stopReason === "stop"
              : entry.message.role === "toolResult"),
        );
      if (row === undefined) {
        throw new Error(`Missing projected ${target} to edit`);
      }
      return { entries: [{ type: "context_edit", targetId: row.id, replacement }] };
    });
  };
}

const note = { type: "custom", customType: "note", data: {} } as const;

const addNote: ExtensionFactory = (pi) => {
  pi.on("agent_before_settle", (_event, ctx) =>
    ctx.sessionManager
      .getBranch()
      .some((entry) => entry.type === "custom" && entry.customType === "note")
      ? undefined
      : { entries: [note] },
  );
};

function customTypes(entry: SessionEntry): Array<string> {
  return entry.type === "custom" || entry.type === "custom_message" ? [entry.customType] : [];
}

function withEarlierStop(cwd: string) {
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: "Earlier request", timestamp: EPOCH });
  manager.appendMessage(assistant(OPUS, [{ type: "text", text: "Earlier clean stop" }], "stop"));
  return manager;
}

describe("earlier extensions' boundary drafts", () => {
  test.each([
    [
      "push",
      [UNFINISHED, FINISHED],
      positive(),
      ["pi-continue-toggle", "note", "pi-continue-decision", "pi-continue"],
    ],
    ["leave", [FINISHED], negative, ["pi-continue-toggle", "note", "pi-continue-decision"]],
  ])(
    "keeps the note once before the decision and any nudge on %s",
    async (_label, steps, answers, types) => {
      const h = await sessionWith({ steps, answers, before: addNote });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(steps.length);
      expect(h.asks).toHaveBeenCalledTimes(2);
      expect(h.manager.getBranch().flatMap((entry) => customTypes(entry))).toStrictEqual(types);
      expect(h.boundaries[0]?.entries[0]).toStrictEqual(note);
      expect(h.asks.mock.calls[0]?.[1].state.packet).toContain("1 user messages in total");
    },
  );

  test.each([
    ["no draft", {}, "  result: removed output", true],
    [
      "pending deletion",
      { before: editOnSettle("toolResult", null) },
      "## Last 0 tool calls before the stop",
      false,
    ],
  ])(
    "checks a clean stop while respecting tool-result visibility: %s",
    async (_label, earlier, evidence, outputVisible) => {
      const h = await sessionWith({ steps: [PROBE, FINISHED], answers: negative, ...earlier });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.probes).toHaveBeenCalledTimes(1);
      expect(h.asks).toHaveBeenCalledTimes(2);
      const [full, short] = h.asks.mock.calls.map(([, context]) => context.state);
      expect(full?.packet).toContain(evidence);
      expect(JSON.stringify(full).includes("removed output")).toBe(outputVisible);
      expect(JSON.stringify(short)).not.toContain("removed output");
      expect(h.decisions()).toStrictEqual([
        { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
      ]);
    },
  );

  test.each([
    [
      "replacing",
      { content: "Replaced" },
      { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Replaced" }] },
    ],
    ["deleting", null, { role: "user" }],
  ])(
    "skips the check entirely when %s the current final stop",
    async (_label, replacement, tail) => {
      const h = await sessionWith({
        steps: [FINISHED],
        answers: positive(),
        before: editOnSettle("stop", replacement),
        manager: withEarlierStop,
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(1);
      expect(h.asks).not.toHaveBeenCalled();
      expect(h.decisions()).toHaveLength(0);
      expect(h.nudges()).toHaveLength(0);
      expect(h.boundaries[0]?.entries).toMatchObject([{ type: "context_edit", replacement }]);
      expect(h.boundaries[0]?.context.contextMessages.at(-1)).toMatchObject(tail);
    },
  );
});

function launch(
  manager: SessionManager,
  details: { agentId?: string | number; status?: string } | null,
  toolName = "subagent",
) {
  manager.appendMessage({
    role: "toolResult",
    toolName,
    toolCallId: "background-result",
    content: [{ type: "text", text: "Subagent update" }],
    details,
    timestamp: EPOCH,
    isError: false,
  });
}

function record(manager: SessionManager, id: string) {
  manager.appendCustomEntry("subagents:record", { id });
}

function withRelaunch(cwd: string) {
  const s = SessionManager.inMemory(cwd);
  record(s, "foreground");
  launch(s, { agentId: "foreground", status: "completed" });
  launch(s, { agentId: "resumed", status: "background" });
  record(s, "resumed");
  launch(s, { agentId: "resumed", status: "background" });
  record(s, "different-id");
  return s;
}

function withTwoOpen(cwd: string) {
  const s = SessionManager.inMemory(cwd);
  launch(s, { status: "foreground", agentId: "foreground" });
  launch(s, { status: "completed", agentId: "completed" });
  launch(s, { status: "background", agentId: 42 });
  launch(s, null);
  launch(s, { status: "background", agentId: "one" });
  launch(s, { status: "background", agentId: "two" });
  launch(s, { status: "background", agentId: "one" });
  s.appendCustomEntry("subagents:record", { id: 42 });
  launch(s, { status: "background", agentId: "unrelated-tool" }, "probe");
  s.appendCustomEntry("note", { id: "two" });
  return s;
}

describe("background subagent ownership", () => {
  test("relaunching the same ID blocks checks again until a new matching result is recorded", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, UNFINISHED, PROBE, FINISHED],
      answers: [...positive(), ...negative],
      manager: withRelaunch,
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Review the parser and test it");
    expect(h.requests).toHaveLength(1);
    expect(h.asks).not.toHaveBeenCalled();
    expect(h.decisions()).toHaveLength(0);
    record(h.manager, "resumed");
    await h.session.sendCustomMessage(
      { customType: "subagent-notification", content: "Review done", display: true },
      { triggerTurn: true },
    );
    expect(h.requests).toHaveLength(4);
    expect(h.sent(1)?.at(-1)).toBe("Review done");
    expect(h.sent(2)?.at(-1)).toBe(NUDGE);
    expect(h.probes).toHaveBeenCalledTimes(1);
    expect(h.asks).toHaveBeenCalledTimes(4);
    expect(h.decisions()).toStrictEqual([
      { push: true, score: 1, cut: 0.84, reason: "announced_not_started" },
      { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
    ]);
  });

  test("counts distinct still-open IDs and ignores completed, foreground and malformed rows", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, UNFINISHED, FINISHED],
      answers: negative,
      manager: withTwoOpen,
    });
    await h.session.prompt("/continue on");
    expect(openSubagents(h.manager.getBranch())).toBe(2);
    await h.session.prompt("Review the parser and test it");
    record(h.manager, "one");
    expect(openSubagents(h.manager.getBranch())).toBe(1);
    const notification = {
      customType: "subagent-notification",
      content: "Review done",
      display: true,
    };
    await h.session.sendCustomMessage(notification, { triggerTurn: true });
    expect(h.asks).not.toHaveBeenCalled();
    record(h.manager, "two");
    expect(openSubagents(h.manager.getBranch())).toBe(0);
    await h.session.sendCustomMessage(notification, { triggerTurn: true });
    expect(h.requests).toHaveLength(3);
    expect(h.asks).toHaveBeenCalledTimes(2);
  });
});
