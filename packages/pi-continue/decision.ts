import type { ClassifierContext, ClassifierResult } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clip } from "./classifier-input";
import type { ClassifierInput } from "./classifier-input";
import { RUBRIC } from "./rubric";

const TIMEOUT_MS = 2000;
const TRANSCRIPT_LIMIT = 56_000;

const UNFINISHED = {
  announced_not_started: "It announced an ordered step and stopped without starting it",
  gave_up_early: "It stopped with ordered work unfinished, although it could have carried on",
  needless_question:
    "It asked something the user had already settled, or a routine choice it could make itself",
  question_other_work:
    "It asked a real question, but other ordered work could go ahead without the answer",
  waiting_other_work:
    "It is waiting for something, but other ordered work could go ahead meanwhile",
};

const HELD = {
  blocked_on_user:
    "Everything ordered that is left needs the user's decision, approval, sign-in or action",
  waiting: "Everything ordered that is left waits for something already running or due later",
  told_to_stop: "The user told it to stop, pause or report back first",
};

const NEVER_PUSH = new Set(["blocked_on_user", "told_to_stop"]);

const REASONS = {
  ...UNFINISHED,
  ...HELD,
  finished: "What the user ordered is done or answered",
  not_ordered:
    "What remains is only the agent's own suggestion, or work the user has not ordered yet",
  other: "None of these",
};

const SHARED_QUESTIONS = {
  step: {
    type: "bool",
    instructions:
      "Is there a step the user ordered that is unfinished and that the agent could start right now, without an answer, approval or sign-in and without waiting?",
    criteria: {
      true: "At least one ordered step is unfinished and nothing stands in its way, even if other steps are blocked",
      false:
        "Every ordered step is done, blocked on a person or waiting, or the work left was never ordered",
    },
  },
  blocked: {
    type: "bool",
    instructions:
      "Is all the ordered work that is left blocked until a person answers, approves, signs in or acts?",
    criteria: {
      true: "Nothing ordered can move without a person",
      false: "Some ordered work can move without a person, or no ordered work is left",
    },
  },
} satisfies ClassifierContext["questions"];

type Answers = {
  readonly unfinished: number;
  readonly held: number;
  readonly step: number;
  readonly push: number;
  readonly reason: string;
};

type Scores = { readonly unfinished: number; readonly notHeld: number; readonly step: number };

const MODEL_SCORING = new Map([
  ["claude-opus-5-6", { cut: 0.84, score: (s: Scores) => (s.unfinished + s.notHeld + s.step) / 3 }],
  ["gpt-6.3-astra", { cut: 0.84, score: (s: Scores) => (s.unfinished + s.notHeld) / 2 }],
]);

export type Verdict = {
  readonly push: boolean;
  readonly score: number;
  readonly cut: number;
  readonly reason: string;
};

export function supportsModel(modelId: string): boolean {
  return MODEL_SCORING.has(modelId);
}

function requests({
  transcript,
  conversation,
  final,
}: ClassifierInput): readonly [ClassifierContext, ClassifierContext] {
  return [
    {
      state: {
        rules: RUBRIC,
        packet: clip(transcript, TRANSCRIPT_LIMIT * 0.4, TRANSCRIPT_LIMIT * 0.6),
      },
      questions: {
        push: {
          type: "bool",
          instructions: "Applying `rules` to `packet`, should the agent be sent back to work?",
          criteria: {
            true: "Under `rules` the decision is push",
            false: "Under `rules` the decision is leave",
          },
        },
        reason: {
          type: "choice",
          instructions: "Which reason in `rules` best describes how the turn in `packet` ended?",
          criteria: REASONS,
        },
        ...SHARED_QUESTIONS,
      },
    },
    {
      state: {
        conversation: clip(conversation, 2500, 13_500),
        final_message: clip(final, 2500, 5500),
      },
      questions: {
        reason: {
          type: "choice",
          instructions:
            "How does `final_message` leave the work the user ordered in `conversation`?",
          criteria: REASONS,
        },
        ...SHARED_QUESTIONS,
      },
    },
  ];
}

function valid(probability: number): number {
  if (probability >= 0 && probability <= 1) {
    return probability;
  }

  throw new Error("Jev gave a probability outside 0 to 1");
}

function read({ answers, stopReason, errorMessage }: ClassifierResult, asksPush: boolean): Answers {
  if (stopReason === "aborted") {
    throw new Error("Jev took longer than two seconds");
  }

  if (stopReason !== "stop") {
    throw new Error(errorMessage ?? `Jev ended with ${stopReason}`);
  }

  const { reason } = answers;

  if (reason?.type !== "choice") {
    throw new Error("Jev gave no reason");
  }

  const probabilityOf = (name: string): number => {
    const answer = answers[name];

    if (answer?.type !== "bool") {
      throw new Error(`Jev gave no answer for ${name}`);
    }

    return valid(answer.probability);
  };
  const total = (reasons: object) =>
    Object.keys(reasons).reduce((sum, name) => sum + valid(reason.probabilities[name] ?? 0), 0);

  const step = probabilityOf("step");

  return {
    unfinished: total(UNFINISHED),
    held: (total(HELD) + probabilityOf("blocked")) / 2,
    step,
    push: asksPush ? probabilityOf("push") : step,
    reason: reason.choice,
  };
}

export async function classifyContinuation(
  input: ClassifierInput,
  modelId: string,
  registry: Pick<ExtensionContext["modelRegistry"], "classify" | "findOfType">,
): Promise<Verdict> {
  const scoring = MODEL_SCORING.get(modelId);
  const jev = registry.findOfType("classifier", "radius", "jev");

  if (scoring === undefined || jev === undefined) {
    throw new Error("Jev isn't available for this model");
  }

  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const ask = async (context: ClassifierContext) =>
    read(
      await registry.classify(jev, context, { signal, maxRetries: 0 }),
      "push" in context.questions,
    );
  const [fullRequest, shortRequest] = requests(input);
  const [full, short] = await Promise.all([ask(fullRequest), ask(shortRequest)]);

  const score = scoring.score({
    unfinished: (full.push + full.unfinished + short.push + short.unfinished) / 4,
    notHeld: 1 - (full.held + short.held) / 2,
    step: (full.step + short.step) / 2,
  });

  return {
    push: score >= scoring.cut && !NEVER_PUSH.has(full.reason),
    score,
    cut: scoring.cut,
    reason: full.reason,
  };
}
