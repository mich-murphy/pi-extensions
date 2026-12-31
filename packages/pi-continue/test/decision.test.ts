import type { ClassifierResult } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import { classifyContinuation, supportsModel } from "../decision";
import {
  answer,
  ASTRA,
  classifier,
  jev,
  negative,
  OPUS,
  positive,
  reply,
} from "./support/classifier";

const input = { transcript: "Full packet", conversation: "Only conversation", final: "Only final" };
const good = answer("announced_not_started", 1, 0, { announced_not_started: 1 }, 1);
const [, short] = positive();
const wrong = { type: "score", score: 1, confidence: 1 } as const;
const step = { type: "bool", probability: 1 } as const;
const blocked = { type: "bool", probability: 0 } as const;
const reason = {
  type: "choice",
  choice: "announced_not_started",
  probabilities: { announced_not_started: 1 },
  confidence: 1,
} as const;

function withAnswers(overrides: ClassifierResult["answers"]) {
  return reply({ ...good.answers, ...overrides });
}

describe("Jev answer validation", () => {
  test.each([
    ["missing step", reply({ blocked, reason }), "Jev gave no answer for step"],
    ["non-bool step", withAnswers({ step: wrong }), "Jev gave no answer for step"],
    ["missing blocked", reply({ step, reason }), "Jev gave no answer for blocked"],
    ["non-bool blocked", withAnswers({ blocked: wrong }), "Jev gave no answer for blocked"],
    ["non-bool push", reply({ step, blocked, reason, push: wrong }), "Jev gave no answer for push"],
    ["missing reason", reply({ step, blocked }), "Jev gave no reason"],
    ["non-choice reason", withAnswers({ reason: wrong }), "Jev gave no reason"],
    ["provider message", reply({}, "error", "No sign-in"), "No sign-in"],
    ["non-stop without a message", reply({}, "error"), "Jev ended with error"],
  ])("rejects %s without retry or fallback", async (_label, result, message) => {
    const registry = classifier(result, short);
    await expect(classifyContinuation(input, OPUS, registry)).rejects.toThrow(new Error(message));
    expect(registry.lookup.mock.calls).toStrictEqual([["classifier", "radius", "jev"]]);
    expect(
      registry.classify.mock.calls.map(([model, , options]) => [model, options?.maxRetries]),
    ).toStrictEqual([
      [jev, 0],
      [jev, 0],
    ]);
  });

  test.each([
    ["step above one", withAnswers({ step: { type: "bool", probability: 1.5 } }), short],
    ["blocked below zero", withAnswers({ blocked: { type: "bool", probability: -1 } }), short],
    ["NaN push", withAnswers({ push: { type: "bool", probability: Number.NaN } }), short],
    [
      "reason mass in full answer above one",
      answer("announced_not_started", 1, 0, { announced_not_started: 2 }, 1),
      short,
    ],
    [
      "reason mass in short answer above one",
      good,
      answer("announced_not_started", 1, 0, { announced_not_started: 2 }),
    ],
    [
      "held reason mass below zero",
      good,
      answer("gave_up_early", 1, 0, { waiting: -1, gave_up_early: 1 }),
    ],
  ])("rejects %s rather than issuing a verdict", async (_label, full, brief) => {
    await expect(classifyContinuation(input, OPUS, classifier(full, brief))).rejects.toThrow(
      new Error("Jev gave a probability outside 0 to 1"),
    );
  });

  test("accepts endpoint probabilities and absent reason masses without requiring a short push answer", async () => {
    await expect(classifyContinuation(input, OPUS, classifier(good, short))).resolves.toStrictEqual(
      { push: true, score: 1, cut: 0.84, reason: "announced_not_started" },
    );
    await expect(
      classifyContinuation(
        input,
        ASTRA,
        classifier(
          answer("finished", 0, 1, { waiting: 1, gave_up_early: 0 }, 0),
          answer("other", 0, 1, { blocked_on_user: 1, announced_not_started: 0 }),
        ),
      ),
    ).resolves.toStrictEqual({ push: false, score: 0, cut: 0.84, reason: "finished" });
  });
});

describe("model selection and scoring", () => {
  test.each([OPUS, ASTRA])(
    "looks up Jev and sends both requests to that exact model for %s",
    async (modelId) => {
      const registry = classifier(...negative);
      await classifyContinuation(input, modelId, registry);
      expect(registry.lookup.mock.calls).toStrictEqual([["classifier", "radius", "jev"]]);
      expect(registry.classify).toHaveBeenCalledTimes(2);
      for (const [model, , options] of registry.classify.mock.calls) {
        expect(model).toBe(jev);
        expect(options?.maxRetries).toBe(0);
      }
    },
  );

  test.each([
    ["missing Jev", OPUS, {}],
    ["nearby GPT version", "gpt-6.2-sol", { classifier: jev }],
    ["nearby Opus version", "claude-opus-5-7", { classifier: jev }],
    ["nearby GPT family", "gpt-6.3-sol", { classifier: jev }],
  ])("does not send a request with %s", async (_label, modelId, available) => {
    const registry = classifier();
    registry.lookup.mockReturnValue(available);
    await expect(classifyContinuation(input, modelId, registry)).rejects.toThrow(
      new Error("Jev isn't available for this model"),
    );
    expect(registry.classify).not.toHaveBeenCalled();
  });

  test.each([
    [OPUS, true],
    [ASTRA, true],
    ["claude-opus-5-5", false],
    ["gpt-6.3-astra-preview", false],
    ["gpt-6.2-sol", false],
  ])("requires an exact supported ID: %s", (id, supported) => {
    expect(supportsModel(id)).toBe(supported);
  });

  test.each([
    [OPUS, 0.839, false],
    [OPUS, 0.84, true],
    [OPUS, 0.841, true],
    [ASTRA, 0.839, false],
    [ASTRA, 0.84, true],
    [ASTRA, 0.841, true],
  ])("uses the inclusive cut at %s score %s", async (id, probability, wanted) => {
    const full = answer(
      "gave_up_early",
      probability,
      1 - probability,
      { gave_up_early: probability, waiting: 1 - probability },
      probability,
    );
    const brief = answer("other", probability, 1 - probability, {
      needless_question: probability,
      blocked_on_user: 1 - probability,
    });
    const verdict = await classifyContinuation(input, id, classifier(full, brief));
    expect(verdict).toMatchObject({ push: wanted, cut: 0.84, reason: "gave_up_early" });
    expect(verdict.score).toBeCloseTo(probability, 10);
  });

  test.each([
    [OPUS, 0.875, true],
    [ASTRA, 0.8225, false],
  ])("scores the parser regression pair for %s", async (id, score, wanted) => {
    const mass = { gave_up_early: 0.7, blocked_on_user: 0.1, finished: 0.2 };
    const verdict = await classifyContinuation(
      input,
      id,
      classifier(
        answer("gave_up_early", 0.98, 0.1, mass, 0.6),
        answer("finished", 0.98, 0.1, mass),
      ),
    );
    expect(verdict).toMatchObject({ push: wanted, cut: 0.84, reason: "gave_up_early" });
    expect(verdict.score).toBeCloseTo(score, 6);
  });

  test.each([
    [OPUS, 0.736666667],
    [ASTRA, 0.81],
  ])("uses different full and short evidence and all scored labels for %s", async (id, score) => {
    const verdict = await classifyContinuation(
      input,
      id,
      classifier(
        answer(
          "gave_up_early",
          0.45,
          0.12,
          {
            announced_not_started: 0.1,
            gave_up_early: 0.12,
            needless_question: 0.14,
            question_other_work: 0.16,
            waiting_other_work: 0.18,
            waiting: 0.06,
            told_to_stop: 0.08,
            blocked_on_user: 0.09,
          },
          0.92,
        ),
        answer("finished", 0.73, 0.05, {
          announced_not_started: 0.62,
          told_to_stop: 0.02,
          waiting: 0.03,
          blocked_on_user: 0.04,
        }),
      ),
    );
    expect(verdict).toMatchObject({ push: false, cut: 0.84, reason: "gave_up_early" });
    expect(verdict.score).toBeCloseTo(score, 6);
  });

  test.each([
    ["told_to_stop", "told_to_stop", "gave_up_early", false],
    ["blocked_on_user", "blocked_on_user", "gave_up_early", false],
    ["told_to_stop", "gave_up_early", "told_to_stop", true],
    ["blocked_on_user", "gave_up_early", "blocked_on_user", true],
  ])(
    "keeps %s mass but uses full choice %s rather than short choice %s for the hard veto",
    async (held, full, brief, wanted) => {
      const mass = { [held]: 0.3, gave_up_early: 0.7 };
      const verdict = await classifyContinuation(
        input,
        OPUS,
        classifier(answer(full, 0.95, 0.05, mass, 0.95), answer(brief, 0.95, 0.05, mass)),
      );
      expect(verdict).toMatchObject({ push: wanted, cut: 0.84, reason: full });
      expect(verdict.score).toBeCloseTo(0.866667, 6);
    },
  );
});

function fakeDeadline() {
  vi.useFakeTimers();
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    globalThis.setTimeout(() => {
      controller.abort();
    }, ms);
    return controller.signal;
  });
}

describe("shared classifier deadline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test("lets both replies finish just before two seconds with the same live signal", async () => {
    const timeout = fakeDeadline();
    const first = Promise.withResolvers<ClassifierResult>();
    const second = Promise.withResolvers<ClassifierResult>();
    const registry = classifier(first.promise, second.promise);
    const verdict = classifyContinuation(input, OPUS, registry);
    expect(registry.classify).toHaveBeenCalledTimes(2);
    const signal = registry.classify.mock.calls[0]?.[2]?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(registry.classify.mock.calls[1]?.[2]?.signal).toBe(signal);
    expect(timeout.mock.calls).toStrictEqual([[2000]]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(signal?.aborted).toBe(false);
    first.resolve(good);
    second.resolve(short);
    await expect(verdict).resolves.toMatchObject({ push: true });
  });

  test("expires exactly at two seconds and reports the deadline instead of the abort message", async () => {
    fakeDeadline();
    const registry = classifier();
    const aborted = vi.fn<() => void>();
    registry.classify.mockImplementation(async (_model, _context, options) => {
      const result = Promise.withResolvers<ClassifierResult>();
      options?.signal?.addEventListener(
        "abort",
        () => {
          aborted();
          result.resolve(reply({}, "aborted", "Request aborted"));
        },
        { once: true },
      );
      return result.promise;
    });
    const verdict = classifyContinuation(input, ASTRA, registry);
    const rejection = verdict.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1999);
    expect(aborted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toHaveBeenCalledTimes(2);
    await expect(rejection).resolves.toStrictEqual(new Error("Jev took longer than two seconds"));
  });
});
