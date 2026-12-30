import { TEXT } from "../../contract.ts";
import type { RunOutcome } from "../../contract.ts";
import { choice } from "../fixtures/coordinator-host.ts";
import { endingWindowQuestion } from "../fixtures/delivery-oracle.ts";
import type { Disposition, Sent } from "../fixtures/delivery-oracle.ts";
import type { EndingCheck, EndingSchedule } from "./ending-generators.ts";
import { answer } from "./section15-harness.ts";
import type { Board } from "./section15-harness.ts";

const oldAnswer = answer("answer from the old run");
export const nextAnswer = answer("answer from the successor");
export const wakeAnswer = answer("answer from the final wake");
const launchFailure = { state: "failed", text: TEXT.failed(TEXT.notStarted) } as const;
const providerFailure = { state: "failed", text: "Failed: synthetic provider error." } as const;
const stopped = { state: "stopped", text: TEXT.userStopped } as const;
const exited = { state: "failed", text: TEXT.failed(TEXT.childExited) } as const;

type Item = Sent & {
  receipt: { done: boolean; got?: unknown };
  beforeExit: boolean;
  first: boolean;
};

export function endingWindow(b: Board, config: EndingSchedule) {
  const questions: Array<Item> = [];
  const reports: Array<{ id: string; text: string }> = [];
  const setupInputs: Array<string> = [];
  const arrivals: Array<{ question: string } | { report: string }> = [];
  const endings = new Map<string, Disposition>();
  const counts: Record<string, number> = {};
  const defects: Record<EndingCheck, Array<string>> = {
    questions: [],
    restore: [],
    evidence: [],
    model: [],
    delivery: [],
    progress: [],
    reportWake: [],
    withdrawn: [],
    recovery: [],
  };
  let beforeExit = true;
  let firstTaken = false;
  let unreadFallback = false;
  let archived = false;
  let restored = false;
  let closed = false;
  let windowSettled = false;
  let stopBeforeExit = false;
  let model = choice.model as string;
  const held = new Set<string>();
  const savedHold = new Set<string>();
  const withdrawn = new Set<string>();
  const withdrawnBeforeExit = new Set<string>();
  const heldReports = new Set<string>();
  const atExit = new Set<string>();
  function holdReports() {
    for (const { id } of reports) {
      heldReports.add(id);
    }
  }
  const did = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  function question(
    receipt: Awaited<ReturnType<Board["send"]>>,
    wait: boolean,
    from = "main",
    first = false,
  ) {
    arrivals.push({ question: receipt.text });
    questions.push({
      text: receipt.text,
      id: receipt.id,
      receipt: receipt.observed,
      wait,
      from,
      to: "A",
      beforeExit,
      first,
    });
  }
  function cutoff(save: boolean, archive: boolean) {
    stopBeforeExit ||= beforeExit;
    for (const { text } of questions) {
      (save && archive ? withdrawn : held).add(text);
      if (save && archive && beforeExit) {
        withdrawnBeforeExit.add(text);
      }
      if (save && !archive) {
        savedHold.add(text);
      }
    }
    holdReports();
    archived ||= save && archive;
    if (save && archive) {
      restored = false;
    }
  }
  function restore() {
    restored ||= archived;
    archived = false;
  }
  function transportOutcome(): RunOutcome {
    if (stopBeforeExit && (!firstTaken || unreadFallback)) {
      return stopped;
    }
    switch (config.ending) {
      case "answer": {
        return firstTaken && !unreadFallback ? oldAnswer : exited;
      }
      case "provider": {
        return firstTaken && unreadFallback ? exited : providerFailure;
      }
      case "failed-launch":
      case "no-process": {
        return launchFailure;
      }
      case "unacknowledged": {
        return exited;
      }
      case "stopped": {
        return stopped;
      }
      default: {
        return exited;
      }
    }
  }
  const hasEvidence = () => firstTaken && !unreadFallback;
  function holdAtEnd(failedReport: boolean) {
    if (closed) {
      holdReports();
    } else if (failedReport) {
      for (const id of atExit) {
        heldReports.add(id);
      }
    }
  }
  function settle() {
    if (windowSettled) {
      return;
    }
    windowSettled = true;
    const outcome = transportOutcome();
    const evidence = hasEvidence();
    const establishedFailure = !closed && outcome.state === "failed";
    const reportFirst = config.first === "report" && !evidence;
    holdAtEnd(reportFirst && establishedFailure);
    const onceEnded =
      config.first === "once" &&
      !restored &&
      (evidence ||
        establishedFailure ||
        (closed && !questions.some(({ first, text }) => first && held.has(text))));
    archived ||= onceEnded;
    const oldest = questions.find(
      ({ beforeExit: eligible, text, ok }) =>
        eligible && ok !== false && !withdrawnBeforeExit.has(text),
    );
    for (const entry of questions) {
      const { text, beforeExit: eligible, first } = entry;
      const decision = endingWindowQuestion(
        {
          part: "old",
          archive: withdrawn.has(text),
          stop: held.has(text),
          closed,
          onceEnded,
        },
        {
          beforeExit: eligible,
          first,
          taken: first && evidence,
          withdrawnBeforeExit: withdrawnBeforeExit.has(text),
        },
        { outcome, establishedFailure, reportFirst, oldestEligible: entry === oldest },
      );
      if (decision.disposition !== undefined) {
        endings.set(text, decision.disposition);
      }
    }
  }
  function restart() {
    closed = true;
    held.clear();
    for (const text of savedHold) {
      held.add(text);
    }
    for (const entry of questions) {
      if (entry.wait && !entry.receipt.done) {
        entry.cancelled = true;
      }
    }
    settle();
  }
  function assign(part: "next" | "wake") {
    for (const { text, ok } of questions) {
      const current = endings.get(text);
      if (ok !== false && (current === undefined || current === "held")) {
        endings.set(text, { part, outcome: part === "next" ? nextAnswer : wakeAnswer });
      }
    }
  }
  return {
    b,
    config,
    questions,
    arrivals,
    setupInputs,
    reports,
    endings,
    counts,
    defects,
    did,
    question,
    cutoff,
    settle,
    restore,
    restart,
    assign,
    exit() {
      if (beforeExit) {
        for (const { id } of reports) {
          atExit.add(id);
        }
      }
      beforeExit = false;
    },
    afterExitReport: () => reports.some(({ id }) => !atExit.has(id)),
    taken(value: boolean) {
      firstTaken = value;
    },
    noEvidence(value: boolean) {
      unreadFallback = value;
    },
    report(report: { id: string; text: string }) {
      arrivals.push({ report: report.id });
      reports.push(report);
      if (archived || closed) {
        heldReports.add(report.id);
      }
    },
    readyReport: () =>
      !archived &&
      reports.some(
        ({ id }, i) =>
          !heldReports.has(id) &&
          !(config.first === "report" && i === 0 && firstTaken && !unreadFallback),
      ),
    outcome: transportOutcome,
    stopBeforeExit: () => stopBeforeExit,
    hasEvidence,
    firstTaken: () => firstTaken,
    hadMissingEvidence: () => firstTaken && unreadFallback,
    update(next: string) {
      model = next;
    },
    model: () => model,
  };
}
export type EndingWindow = ReturnType<typeof endingWindow>;
