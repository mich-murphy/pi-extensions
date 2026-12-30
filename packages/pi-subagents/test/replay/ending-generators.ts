import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, sampledFrom } from "@hegeldev/hegel/generators";

const stages = ["exiting", "unread", "read", "retry"] as const;
const firsts = ["question", "once", "report"] as const;
const endings = [
  "answer",
  "provider",
  "no-process",
  "failed-launch",
  "unacknowledged",
  "stopped",
] as const;
const actions = [
  "wait",
  "send",
  "sibling",
  "report",
  "stop",
  "archive",
  "restore",
  "menu",
  "model",
  "move",
  "replace",
  "put-back",
  "write",
  "close",
  "crash",
] as const;
export const endingChecks = [
  "questions",
  "restore",
  "evidence",
  "model",
  "delivery",
  "progress",
  "reportWake",
  "withdrawn",
  "recovery",
] as const;
export type EndingCheck = (typeof endingChecks)[number];
export type EndingAction = { kind: (typeof actions)[number]; fail: boolean };
export type EndingSchedule = {
  stage: (typeof stages)[number];
  first: (typeof firsts)[number];
  ending: (typeof endings)[number];
  taken: boolean;
  queuedReport: boolean;
  preQuestions: ReadonlyArray<boolean>;
  actions: ReadonlyArray<EndingAction>;
};

const startingDomain = {
  questions: ["report", "question", "report", "once"],
  restore: firsts,
  evidence: firsts,
  model: firsts,
  delivery: firsts,
  progress: firsts,
  reportWake: ["report"],
  withdrawn: ["report"],
  recovery: ["report"],
} as const;
const actionDomain = {
  questions: ["wait", "send", "sibling", "model", "stop"],
  restore: ["archive", "restore"],
  evidence: ["move", "replace", "put-back"],
  model: ["model", "wait", "send"],
  delivery: actions,
  progress: actions,
  reportWake: ["report", "stop", "send", "wait"],
  withdrawn: ["archive", "restore", "wait", "send"],
  recovery: ["close", "crash"],
} as const;
const endingDomain = {
  questions: ["no-process", "failed-launch", ...endings],
  restore: ["stopped", "answer", "provider", ...endings],
  evidence: ["answer", "provider", ...endings],
  model: endings,
  delivery: endings,
  progress: endings,
  reportWake: ["failed-launch", "unacknowledged"],
  withdrawn: ["failed-launch"],
  recovery: ["failed-launch"],
} as const;

export function endingSchedule(tc: TestCase, check: EndingCheck): EndingSchedule {
  const ending = tc.draw(sampledFrom<(typeof endings)[number]>(endingDomain[check]));
  let stageDomain: ReadonlyArray<(typeof stages)[number]> = stages;
  if (ending === "no-process") {
    stageDomain = ["retry"];
  } else if (check === "recovery") {
    stageDomain = ["unread", "read", "retry"];
  } else if (check === "withdrawn") {
    stageDomain = ["exiting"];
  } else if (check === "restore") {
    stageDomain = ["exiting", "exiting", "exiting", ...stages];
  }
  return {
    ending,
    stage: tc.draw(sampledFrom(stageDomain)),
    first: tc.draw(sampledFrom<(typeof firsts)[number]>(startingDomain[check])),
    taken: tc.draw(booleans()),
    queuedReport: tc.draw(check === "restore" ? sampledFrom([true, true, false]) : booleans()),
    preQuestions: tc.draw(
      arrays(booleans(), {
        maxSize: 2,
      }),
    ),
    actions: tc
      .draw(
        arrays(sampledFrom<(typeof actions)[number]>(actionDomain[check]), {
          minSize: 1,
          maxSize: 4,
        }),
      )
      .map((kind) => ({ kind, fail: tc.draw(booleans()) })),
  };
}

export const endingCaseCounts = {
  questions: 90,
  restore: 220,
  evidence: 90,
  model: 90,
  delivery: 90,
  progress: 90,
  reportWake: 150,
  withdrawn: 90,
  recovery: 90,
} satisfies Record<EndingCheck, number>;
