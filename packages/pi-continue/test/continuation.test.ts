import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { ASTRA, negative, OPUS, positive } from "./support/classifier";
import { assistant, EPOCH } from "./support/messages";
import { FINISHED, NUDGE, PROBE, sessionWith, UNFINISHED } from "./support/session";

function toggleRows(entry: SessionEntry): Array<unknown> {
  return entry.type === "custom" && entry.customType === "pi-continue-toggle" ? [entry.data] : [];
}

describe("opt-in and continuation", () => {
  test("starts off and explicit and bare commands save the setting without prompting the model", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, UNFINISHED, FINISHED, UNFINISHED],
      answers: positive(),
    });
    const command = h.session.extensionRunner.getCommand("continue");
    expect(command?.description).toMatch(/automatic continue.*(?:on or off).*session/iu);
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(1);
    expect(h.asks).not.toHaveBeenCalled();
    await h.session.prompt("/continue on");
    expect(h.requests).toHaveLength(1);
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(3);
    expect(h.asks).toHaveBeenCalledTimes(2);
    await h.session.prompt("/continue off");
    expect(h.requests).toHaveLength(3);
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(4);
    expect(h.asks).toHaveBeenCalledTimes(2);
    await h.session.prompt("/continue");
    await h.session.prompt("/continue maybe");
    await h.session.prompt("/continue");
    expect(h.requests).toHaveLength(4);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.notices.mock.calls).toStrictEqual([
      ["Automatic continue is on for this session.", "info"],
      ["Automatic continue is off for this session.", "info"],
      ["Automatic continue is on for this session.", "info"],
      ["Usage: /continue [on|off]", "warning"],
      ["Automatic continue is off for this session.", "info"],
    ]);
    const id = h.manager.getSessionId();
    expect(h.manager.getBranch().flatMap((entry) => toggleRows(entry))).toStrictEqual([
      { version: 1, enabled: true, sessionId: id },
      { version: 1, enabled: false, sessionId: id },
      { version: 1, enabled: true, sessionId: id },
      { version: 1, enabled: false, sessionId: id },
    ]);
  });

  test("applies unsaved on and off commands live and warns that they last only until reload or reopen", async () => {
    const h = await sessionWith({ steps: [UNFINISHED, FINISHED, UNFINISHED], answers: positive() });
    const save = vi.spyOn(h.manager, "appendCustomEntry");
    onTestFinished(() => {
      save.mockRestore();
    });
    save.mockImplementationOnce(() => {
      throw new Error("Synthetic save failure");
    });
    await h.session.prompt("/continue on");
    expect(h.requests).toHaveLength(0);
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)?.at(-1)).toBe(NUDGE);
    expect(h.asks).toHaveBeenCalledTimes(2);
    save.mockImplementationOnce(() => {
      throw new Error("Synthetic save failure");
    });
    await h.session.prompt("/continue off");
    expect(h.requests).toHaveLength(2);
    await h.session.prompt("Test the parser");
    expect(h.requests).toHaveLength(3);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.manager.getBranch().flatMap((entry) => toggleRows(entry))).toStrictEqual([]);
    expect(h.notices.mock.calls).toStrictEqual([
      [
        "Automatic continue is on for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
      [
        "Automatic continue is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
    ]);
  });

  test.each([
    [OPUS, 1 / 3],
    [ASTRA, 0.5],
  ])(
    "writes the hidden decision before one visible nudge and checks again after tool work on %s",
    async (active, leaveScore) => {
      const h = await sessionWith({
        active,
        steps: [UNFINISHED, PROBE, FINISHED],
        answers: [...positive(), ...negative],
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser and test it");
      expect(h.requests).toHaveLength(3);
      expect(h.probes).toHaveBeenCalledTimes(1);
      expect(h.asks).toHaveBeenCalledTimes(4);
      expect(h.decisions()).toStrictEqual([
        { push: true, score: 1, cut: 0.84, reason: "announced_not_started" },
        { push: false, score: leaveScore, cut: 0.84, reason: "finished" },
      ]);
      expect(h.nudges()).toHaveLength(1);
      expect(h.sent(1)).toStrictEqual(["", "Fix the parser and test it", UNFINISHED, NUDGE]);
      expect(h.boundaries.map(({ entries, continue: next }) => [next, entries])).toStrictEqual([
        [
          true,
          [
            {
              type: "custom",
              customType: "pi-continue-decision",
              data: { push: true, score: 1, cut: 0.84, reason: "announced_not_started" },
            },
            { type: "custom_message", customType: "pi-continue", content: NUDGE, display: true },
          ],
        ],
        [
          false,
          [
            {
              type: "custom",
              customType: "pi-continue-decision",
              data: {
                push: false,
                score: leaveScore,
                cut: 0.84,
                reason: "finished",
              },
            },
          ],
        ],
      ]);
    },
  );
});

function withUnresolvedCall(cwd: string) {
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: "Fix the parser", timestamp: EPOCH });
  manager.appendMessage(assistant(OPUS, [{ type: "text", text: UNFINISHED }], "stop"));
  manager.appendCustomMessageEntry("pi-continue", NUDGE, true);
  manager.appendMessage(
    assistant(
      OPUS,
      [{ type: "toolCall", id: "unanswered", name: "probe", arguments: {} }],
      "toolUse",
    ),
  );
  return manager;
}

function withOverCapHistory(cwd: string): SessionManager {
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: "Fix the parser", timestamp: EPOCH });
  for (const i of [1, 2, 3, 4]) {
    manager.appendMessage(assistant(OPUS, [{ type: "text", text: UNFINISHED }], "stop"));
    manager.appendCustomMessageEntry("pi-continue", NUDGE, true);
    manager.appendMessage(
      assistant(
        OPUS,
        [{ type: "toolCall", id: `probe-${i}`, name: "probe", arguments: {} }],
        "toolUse",
      ),
    );
    manager.appendMessage({
      role: "toolResult",
      toolName: "probe",
      toolCallId: `probe-${i}`,
      content: [{ type: "text", text: "Checked the parser" }],
      isError: false,
      timestamp: EPOCH,
    });
  }
  return manager;
}

describe("continuation limits within a user prompt", () => {
  test("keeps a low-score decision in history but out of the next model request", async () => {
    const h = await sessionWith({
      steps: [FINISHED, "You’re welcome."],
      answers: [...negative, ...negative],
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(1);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.decisions()).toStrictEqual([
      { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
    ]);
    expect(h.nudges()).toHaveLength(0);
    await h.session.prompt("Thanks");
    expect(h.sent(1)).toStrictEqual(["", "Fix the parser", FINISHED, "Thanks"]);
    expect(JSON.stringify(h.requests[1])).not.toContain("pi-continue-decision");
  });

  test.each([
    ["before the first nudge", [PROBE, UNFINISHED, UNFINISHED], positive(), [2]],
    [
      "between the first and second nudges",
      [UNFINISHED, PROBE, UNFINISHED, UNFINISHED],
      [...positive(), ...positive()],
      [1, 3],
    ],
  ])(
    "does not check again when the only tool work was %s",
    async (_label, steps, answers, resumedRequests) => {
      const h = await sessionWith({ steps, answers });
      await h.session.prompt("/continue on");
      await h.session.prompt("Fix the parser");
      expect(h.requests).toHaveLength(steps.length);
      expect(h.probes).toHaveBeenCalledTimes(1);
      expect(h.asks).toHaveBeenCalledTimes(resumedRequests.length * 2);
      expect(h.nudges()).toHaveLength(resumedRequests.length);
      for (const index of resumedRequests) {
        expect(h.sent(index)?.at(-1)).toBe(NUDGE);
      }
      expect(h.decisions()).toStrictEqual(
        resumedRequests.map(() => ({
          push: true,
          score: 1,
          cut: 0.84,
          reason: "announced_not_started",
        })),
      );
    },
  );

  test("does not count an unresolved tool call after a nudge as work done", async () => {
    const h = await sessionWith({
      manager: withUnresolvedCall,
      steps: [UNFINISHED],
      answers: positive(),
    });
    await h.session.prompt("/continue on");
    await h.session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );
    expect(h.requests).toHaveLength(1);
    expect(h.probes).not.toHaveBeenCalled();
    expect(h.asks).not.toHaveBeenCalled();
    expect(h.nudges()).toHaveLength(1);
    expect(h.decisions()).toHaveLength(0);
  });

  test("a recorded tool failure after a nudge allows another check", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, { call: "unknown-tool" }, UNFINISHED, FINISHED],
      answers: [...positive(), ...positive()],
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(
      h.manager
        .getBranch()
        .filter((entry) => entry.type === "message")
        .map(({ message }) => message),
    ).toContainEqual(expect.objectContaining({ role: "toolResult", isError: true }));
    expect(h.asks).toHaveBeenCalledTimes(4);
    expect(h.nudges()).toHaveLength(2);
    expect(h.requests).toHaveLength(4);
  });

  test("allows three pushes with tool work, then resets the cap on a new user prompt", async () => {
    const h = await sessionWith({
      steps: [
        UNFINISHED,
        PROBE,
        UNFINISHED,
        PROBE,
        UNFINISHED,
        PROBE,
        UNFINISHED,
        UNFINISHED,
        FINISHED,
      ],
      answers: [...positive(), ...positive(), ...positive(), ...positive()],
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(7);
    expect(h.nudges()).toHaveLength(3);
    expect(h.probes).toHaveBeenCalledTimes(3);
    expect(h.asks).toHaveBeenCalledTimes(6);
    await h.session.prompt("Keep going");
    expect(h.requests).toHaveLength(9);
    expect(h.asks).toHaveBeenCalledTimes(8);
    expect(h.nudges()).toHaveLength(4);
    expect(h.sent(8)?.slice(-3)).toStrictEqual(["Keep going", UNFINISHED, NUDGE]);
  });

  test("does not resume a historical prompt whose recorded nudges exceed the cap", async () => {
    const h = await sessionWith({
      manager: withOverCapHistory,
      steps: [UNFINISHED],
      answers: positive(),
    });
    await h.session.prompt("/continue on");
    await h.session.sendCustomMessage(
      { customType: "wake", content: "Wake up", display: true },
      { triggerTurn: true },
    );
    expect(h.requests).toHaveLength(1);
    expect(h.sent(0)?.at(-1)).toBe("Wake up");
    expect(h.asks).not.toHaveBeenCalled();
    expect(h.nudges()).toHaveLength(4);
    expect(h.decisions()).toHaveLength(0);
  });

  test.each(["waiting_other_work", "waiting"])(
    "lets a high-scoring %s verdict push once but not after the resulting tool work",
    async (reason) => {
      const waiting = "CI is still running, and the docs are still to do.";
      const h = await sessionWith({
        steps: [waiting, PROBE, waiting],
        answers: [...positive(reason), ...positive(reason)],
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Update the docs and watch CI");
      expect(h.requests).toHaveLength(3);
      expect(h.probes).toHaveBeenCalledTimes(1);
      expect(h.asks).toHaveBeenCalledTimes(4);
      expect(h.decisions()).toStrictEqual([
        { push: true, score: 1, cut: 0.84, reason },
        { push: false, score: 1, cut: 0.84, reason },
      ]);
      expect(h.nudges()).toHaveLength(1);
    },
  );
  test.each(["waiting_other_work", "waiting"])(
    "still vetoes %s after a second push with tool work",
    async (reason) => {
      const h = await sessionWith({
        steps: [
          UNFINISHED,
          PROBE,
          UNFINISHED,
          PROBE,
          "CI is still running, and the docs are still to do.",
        ],
        answers: [...positive(), ...positive(), ...positive(reason)],
      });
      await h.session.prompt("/continue on");
      await h.session.prompt("Update the docs and watch CI");
      expect(h.requests).toHaveLength(5);
      expect(h.nudges()).toHaveLength(2);
      expect(h.asks).toHaveBeenCalledTimes(6);
      expect(h.decisions().at(-1)).toStrictEqual({ push: false, score: 1, cut: 0.84, reason });
    },
  );
});
