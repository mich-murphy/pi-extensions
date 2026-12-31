import { strict as assert } from "node:assert";
import type { ClassifierResult, Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { negative, positive, reply } from "./support/classifier";
import {
  EPOCH,
  FINISHED,
  model,
  NUDGE,
  PROBE,
  sessionWith,
  UNFINISHED,
  UNSUPPORTED,
} from "./support/session";

const wake = { customType: "wake", content: "Wake up", display: true };
const noSignIn = reply({}, "error", "No sign-in");

type Host = Awaited<ReturnType<typeof sessionWith>>;

function isNudge(message: Message): boolean {
  return (
    message.role === "user" &&
    typeof message.content !== "string" &&
    message.content.some((block) => block.type === "text" && block.text === NUDGE)
  );
}

function holdCheck(host: Host) {
  const started = Promise.withResolvers<undefined>();
  const answer = Promise.withResolvers<ClassifierResult>();
  host.asks.mockImplementationOnce(async () => {
    started.resolve(undefined);
    return answer.promise;
  });
  host.asks.mockImplementationOnce(async () => positive()[1]);
  return { started: started.promise, release: answer.resolve };
}

function isNudgeRow(entry: SessionEntry): boolean {
  return entry.type === "custom_message" && entry.customType === "pi-continue";
}

async function cancelDuringCheck(h: Host, prompt: string) {
  const check = holdCheck(h);
  const turn = h.session.prompt(prompt);
  await check.started;
  const escape = h.session.abort();
  check.release(positive()[0]);
  await turn;
  await escape;
}

describe("changes during a pending classifier check", () => {
  test.each([
    ["disabling", async (h: Host) => h.session.prompt("/continue off"), positive()[0]],
    [
      "switching the active model",
      async (h: Host) => h.session.setModel(model(UNSUPPORTED)),
      positive()[0],
    ],
    [
      "disabling before a delayed failure",
      async (h: Host) => h.session.prompt("/continue off"),
      noSignIn,
    ],
  ])("discards the in-flight outcome after %s", async (_label, change, response) => {
    const h = await sessionWith({ steps: [UNFINISHED] });
    await h.session.prompt("/continue on");
    const check = holdCheck(h);
    const turn = h.session.prompt("Fix the parser");
    await check.started;
    await change(h);
    expect(h.requests).toHaveLength(1);
    h.notices.mockClear();
    check.release(response);
    await turn;
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.requests).toHaveLength(1);
    expect(h.decisions()).toHaveLength(0);
    expect(h.nudges()).toHaveLength(0);
    expect(h.notices).not.toHaveBeenCalled();
    expect(h.status).not.toHaveBeenCalled();
  });

  test("discards the in-flight verdict when Stop there queues and only records the follow-up verdict", async () => {
    const h = await sessionWith({ steps: [UNFINISHED, FINISHED] });
    await h.session.prompt("/continue on");
    const check = holdCheck(h);
    h.asks.mockResolvedValueOnce(negative[0]).mockResolvedValueOnce(negative[1]);
    const turn = h.session.prompt("Fix the parser");
    await check.started;
    await h.session.followUp("Stop there");
    check.release(positive()[0]);
    await turn;
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)?.at(-1)).toBe("Stop there");
    expect(h.asks).toHaveBeenCalledTimes(4);
    expect(h.decisions()).toStrictEqual([
      { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
    ]);
    expect(h.nudges()).toHaveLength(0);
  });

  test("applies the released verdict when the model, toggle and queue still permit continuation", async () => {
    const h = await sessionWith({ steps: [UNFINISHED, FINISHED] });
    await h.session.prompt("/continue on");
    const check = holdCheck(h);
    const turn = h.session.prompt("Fix the parser");
    await check.started;
    expect(h.requests).toHaveLength(1);
    expect(h.decisions()).toHaveLength(0);
    check.release(positive()[0]);
    await turn;
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)?.at(-1)).toBe(NUDGE);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.decisions()).toStrictEqual([
      { push: true, score: 1, cut: 0.84, reason: "announced_not_started" },
    ]);
  });
});

describe("Escape and subsequent model context", () => {
  test("keeps both unanswered nudges out of later requests without losing the older answered nudge", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, PROBE, FINISHED, UNFINISHED, "The parser is ready.", UNFINISHED, " \t"],
      answers: [...positive(), ...negative],
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(3);
    expect(h.cancellations()).toHaveLength(0);

    vi.setSystemTime(EPOCH + 1000);
    await cancelDuringCheck(h, "Test it");
    expect(h.requests).toHaveLength(4);
    expect(h.settled.mock.calls).toStrictEqual([[false], [true]]);
    expect(h.cancellations()).toHaveLength(1);

    h.asks.mockResolvedValueOnce(negative[0]).mockResolvedValueOnce(negative[1]);
    vi.setSystemTime(EPOCH + 2000);
    await h.session.prompt("What changed?");
    expect(h.requests).toHaveLength(5);
    expect(
      h.requests[4]?.filter((message) => isNudge(message)).map((m) => m.timestamp),
    ).toStrictEqual([EPOCH]);

    vi.setSystemTime(EPOCH + 3000);
    await cancelDuringCheck(h, "Test the lexer too");
    expect(h.requests).toHaveLength(6);
    expect(h.settled.mock.calls).toStrictEqual([[false], [true], [false], [true]]);
    expect(h.cancellations()).toHaveLength(2);
    expect(h.nudges().map((entry) => entry.timestamp)).toStrictEqual([
      "2023-11-14T22:13:20.000Z",
      "2023-11-14T22:13:21.000Z",
      "2023-11-14T22:13:23.000Z",
    ]);

    await h.session.prompt("Stop there");
    expect(h.requests).toHaveLength(7);
    expect(h.sent(6)).toContain("What changed?");
    expect(h.sent(6)).toContain("Test the lexer too");
    expect(h.sent(6)).toContain("Stop there");
    expect(
      h.requests[6]?.filter((message) => isNudge(message)).map((m) => m.timestamp),
    ).toStrictEqual([EPOCH]);
    expect(h.asks).toHaveBeenCalledTimes(10);
  });

  test.each([
    ["user", [UNFINISHED, " \t"], "Stop there", async (h: Host) => h.session.prompt("Stop there")],
    [
      "custom",
      [UNFINISHED, PROBE, UNFINISHED],
      "Wake up",
      async (h: Host) => h.session.sendCustomMessage(wake, { triggerTurn: true }),
    ],
  ])(
    "does not send an unanswered nudge after Escape on the next %s turn",
    async (_source, steps, follow, next) => {
      const h = await sessionWith({ steps });
      await h.session.prompt("/continue on");
      h.manager.appendCustomMessageEntry("other-extension", "Keep this notice", true);
      await cancelDuringCheck(h, "Fix the parser");
      expect(h.requests).toHaveLength(1);
      expect(h.cancellations()).toHaveLength(1);
      await next(h);
      expect(h.requests).toHaveLength(steps.length);
      expect(h.asks).toHaveBeenCalledTimes(2);
      expect(h.sent(1)).toContain(follow);
      expect(h.sent(1)).toContain("Keep this notice");
      expect(h.sent(1)).toContain("Fix the parser");
      expect(JSON.stringify(h.requests)).not.toContain(NUDGE);
    },
  );

  test("does not discard an answered nudge when a later Thanks request is aborted", async () => {
    const hold = Promise.withResolvers<undefined>();
    const h = await sessionWith({
      steps: [UNFINISHED, PROBE, FINISHED, { text: "You are welcome", hold: hold.promise }, " \t"],
      answers: [...positive(), ...negative],
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    const thanks = h.session.prompt("Thanks");
    await h.started;
    expect(h.sent(3)).toContain(NUDGE);
    const escape = h.session.abort();
    hold.resolve(undefined);
    await thanks;
    await escape;
    await h.session.prompt("Carry on");
    expect(h.requests).toHaveLength(5);
    expect(h.sent(4)).toContain(NUDGE);
    expect(h.sent(4)).toContain("Carry on");
    expect(h.cancellations()).toHaveLength(1);
  });

  test("keeps a nudge answered by a tool call when Escape prevents a final reply", async () => {
    const resultStarted = Promise.withResolvers<undefined>();
    const releaseResult = Promise.withResolvers<undefined>();
    const h = await sessionWith({
      steps: [FINISHED, UNFINISHED, PROBE, " \t", " \t"],
      answers: [...negative, ...positive()],
      before: (pi) => {
        pi.on("tool_result", async () => {
          resultStarted.resolve(undefined);
          await releaseResult.promise;
        });
      },
    });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    const testing = h.session.prompt("Test it");
    await resultStarted.promise;
    const escape = h.session.abort();
    releaseResult.resolve(undefined);
    await testing;
    await escape;
    expect(h.requests).toHaveLength(3);
    expect(h.sent(2)?.at(-1)).toBe(NUDGE);
    expect(h.probes).toHaveBeenCalledTimes(1);
    expect(h.cancellations()).toHaveLength(1);
    const branch = h.manager.getBranch();
    const afterNudge = branch.slice(branch.findLastIndex((entry) => isNudgeRow(entry)) + 1);
    const messages = afterNudge.filter((entry) => entry.type === "message");
    expect(messages.map((entry) => entry.message)).toMatchObject([
      { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "probe" }] },
      { role: "toolResult", toolName: "probe" },
      { role: "assistant", stopReason: "aborted", content: [] },
    ]);
    await h.session.prompt("Carry on");
    expect(h.requests).toHaveLength(4);
    expect(h.sent(3)).toContain(NUDGE);
    expect(h.sent(3)).toContain("Carry on");

    const lastBeforeAbortPlaceholder = messages[1];
    const marker = h.cancellations()[0];
    assert(lastBeforeAbortPlaceholder !== undefined);
    assert(marker?.type === "custom");
    h.manager.branch(lastBeforeAbortPlaceholder.id);
    h.manager.appendCustomEntry(marker.customType, marker.data);
    await h.session.prompt("Resume the test");
    expect(h.requests).toHaveLength(5);
    expect(h.sent(4)).toContain("Resume the test");
    expect(h.sent(4)).toContain(NUDGE);
    expect(h.asks).toHaveBeenCalledTimes(4);
  });

  test("does not persist a headless Escape as a cancellation that blocks an interactive wake", async () => {
    const hold = Promise.withResolvers<undefined>();
    const headless = await sessionWith({
      interactive: false,
      steps: [FINISHED, { text: UNFINISHED, hold: hold.promise }],
      manager: (cwd) => SessionManager.create(cwd, cwd),
    });
    await headless.session.prompt("/continue on");
    await headless.session.prompt("Fix the parser");
    const testing = headless.session.prompt("Test it");
    await headless.started;
    const escape = headless.session.abort();
    hold.resolve(undefined);
    await testing;
    await escape;
    expect(headless.requests).toHaveLength(2);
    expect(headless.settled.mock.calls).toStrictEqual([[false], [true]]);
    expect(headless.asks).not.toHaveBeenCalled();
    const path = headless.manager.getSessionFile();
    assert(path !== undefined);
    const reopened = await headless.reopen(path, {
      steps: [UNFINISHED, FINISHED],
      answers: positive(),
    });
    expect(reopened.manager.getSessionId()).toBe(headless.manager.getSessionId());
    await reopened.session.sendCustomMessage(wake, { triggerTurn: true });
    expect(reopened.requests).toHaveLength(2);
    expect(reopened.sent(0)).toContain("Test it");
    expect(reopened.sent(0)?.at(-1)).toBe("Wake up");
    expect(reopened.sent(1)?.at(-1)).toBe(NUDGE);
    expect(reopened.asks).toHaveBeenCalledTimes(2);
    expect(reopened.cancellations()).toHaveLength(0);
    expect(headless.cancellations()).toHaveLength(0);
  });

  test("Escape before classification blocks a custom wake but not the next real prompt", async () => {
    const hold = Promise.withResolvers<undefined>();
    const h = await sessionWith({
      steps: [{ text: UNFINISHED, hold: hold.promise }, UNFINISHED, UNFINISHED, FINISHED],
      answers: positive(),
    });
    await h.session.prompt("/continue on");
    const first = h.session.prompt("Fix the parser");
    await h.started;
    const escape = h.session.abort();
    hold.resolve(undefined);
    await first;
    await escape;
    expect(h.requests).toHaveLength(1);
    expect(h.asks).not.toHaveBeenCalled();
    expect(h.cancellations()).toHaveLength(1);
    expect(h.settled.mock.calls).toStrictEqual([[true]]);
    await h.session.sendCustomMessage(wake, { triggerTurn: true });
    expect(h.requests).toHaveLength(2);
    expect(h.sent(1)?.at(-1)).toBe("Wake up");
    expect(h.asks).not.toHaveBeenCalled();
    await h.session.prompt("Keep going");
    expect(h.requests).toHaveLength(4);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.sent(3)?.at(-1)).toBe(NUDGE);
    expect(h.cancellations()).toHaveLength(1);
    expect(h.settled.mock.calls).toStrictEqual([[true], [false], [false]]);
  });
});
