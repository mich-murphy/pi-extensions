import { describe, expect, test } from "vitest";
import { negative, positive, reply } from "./support/classifier";
import { FINISHED, sessionWith, UNFINISHED } from "./support/session";

const fail = reply({}, "error", "No sign-in");
const failure = { push: false, error: "No sign-in" };
const warning = ["Automatic continue couldn't check this turn: No sign-in", "warning"];
const footer = ["continue", "Automatic continue: last check failed"];

describe("classifier failures and recovery", () => {
  test("records each No sign-in failure without pushing and warns once per failure streak", async () => {
    const h = await sessionWith({
      steps: [UNFINISHED, UNFINISHED, " \t", FINISHED, UNFINISHED],
      answers: [fail, fail, fail, fail, ...negative, fail, fail],
    });
    await h.session.prompt("/continue on");
    h.notices.mockClear();
    await h.session.prompt("Fix the parser");
    await h.session.prompt("And the lexer");
    expect(h.requests).toHaveLength(2);
    expect(h.asks).toHaveBeenCalledTimes(4);
    expect(h.decisions()).toStrictEqual([failure, failure]);
    expect(h.notices.mock.calls).toStrictEqual([warning]);
    expect(h.status.mock.calls).toStrictEqual([footer]);
    expect(h.nudges()).toHaveLength(0);
    await h.session.prompt("No need to answer this");
    expect(h.asks).toHaveBeenCalledTimes(4);
    expect(h.status.mock.calls).toStrictEqual([footer]);
    await h.session.prompt("Have you checked it?");
    expect(h.decisions()).toStrictEqual([
      failure,
      failure,
      { push: false, score: 1 / 3, cut: 0.84, reason: "finished" },
    ]);
    expect(h.status.mock.calls).toStrictEqual([footer, ["continue", undefined]]);
    await h.session.prompt("And the tokenizer");
    expect(h.requests).toHaveLength(5);
    expect(h.asks).toHaveBeenCalledTimes(8);
    expect(h.decisions()).toHaveLength(4);
    expect(h.decisions().at(-1)).toStrictEqual(failure);
    expect(h.status.mock.calls).toStrictEqual([footer, ["continue", undefined], footer]);
    expect(h.notices.mock.calls).toStrictEqual([warning, warning]);
    expect(h.nudges()).toHaveLength(0);
  });

  test("clears the failed footer when switched off without checking again", async () => {
    const h = await sessionWith({ steps: [UNFINISHED], answers: [fail, fail] });
    await h.session.prompt("/continue on");
    await h.session.prompt("Fix the parser");
    await h.session.prompt("/continue off");
    expect(h.requests).toHaveLength(1);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.status.mock.calls).toStrictEqual([footer, ["continue", undefined]]);
    expect(h.decisions()).toStrictEqual([failure]);
  });

  test("a full classifier response missing push fails the check instead of nudging", async () => {
    const [, short] = positive();
    const h = await sessionWith({
      steps: [UNFINISHED, FINISHED],
      answers: [short, short, ...positive()],
    });
    await h.session.prompt("/continue on");
    h.notices.mockClear();
    await h.session.prompt("Fix the parser");
    expect(h.decisions()).toStrictEqual([{ push: false, error: "Jev gave no answer for push" }]);
    expect(h.notices.mock.calls).toStrictEqual([
      ["Automatic continue couldn't check this turn: Jev gave no answer for push", "warning"],
    ]);
    expect(h.nudges()).toHaveLength(0);
    expect(h.requests).toHaveLength(1);
  });

  test("records and shows a non-Error rejection from the classifier", async () => {
    const h = await sessionWith({ steps: [UNFINISHED], answers: negative });
    h.asks.mockReset().mockRejectedValue("Offline classifier unavailable");
    await h.session.prompt("/continue on");
    h.notices.mockClear();
    await h.session.prompt("Fix the parser");
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.decisions()).toStrictEqual([{ push: false, error: "Offline classifier unavailable" }]);
    expect(h.notices.mock.calls).toStrictEqual([
      ["Automatic continue couldn't check this turn: Offline classifier unavailable", "warning"],
    ]);
    expect(h.nudges()).toHaveLength(0);
  });

  test.each([
    [
      "malformed answer",
      reply({
        reason: {
          type: "choice",
          choice: "finished",
          probabilities: { finished: 1 },
          confidence: 1,
        },
        blocked: { type: "bool", probability: 0 },
      }),
      "Jev gave no answer for step",
    ],
    ["abort result", reply({}, "aborted", "Request aborted"), "Jev took longer than two seconds"],
  ])("records an exact negative error row for a classifier %s", async (_label, response, error) => {
    const h = await sessionWith({ steps: [UNFINISHED], answers: [response, negative[1]] });
    await h.session.prompt("/continue on");
    h.notices.mockClear();
    await h.session.prompt("Fix the parser");
    expect(h.requests).toHaveLength(1);
    expect(h.asks).toHaveBeenCalledTimes(2);
    expect(h.decisions()).toStrictEqual([{ push: false, error }]);
    expect(h.notices.mock.calls).toStrictEqual([
      [`Automatic continue couldn't check this turn: ${error}`, "warning"],
    ]);
    expect(h.nudges()).toHaveLength(0);
  });
});
