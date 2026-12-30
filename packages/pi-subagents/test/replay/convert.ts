import type { ModelChoice, ToolAction, ToolArgs } from "../../contract.ts";
import type { History, HistoryEvent, HistoryRun } from "./history.ts";

export const replayModel: ModelChoice = {
  provider: "fixture",
  model: "one",
  thinking: "off",
};

type Call = { [A in ToolAction]: { action: A; args: ToolArgs<A> } }[ToolAction];
type Step = { id: number; at: number; call: Call; sender: string };
export type RunScript = HistoryRun & { id: number; at: number; resume: boolean };
type Drop = "timedWait" | "turnLimit" | "agentType" | "transcript" | "modelValue";
const drops = (): Record<Drop, number> => ({
  timedWait: 0,
  turnLimit: 0,
  agentType: 0,
  transcript: 0,
  modelValue: 0,
});

const scriptWait = (event: HistoryEvent) => (event.callMs ?? 0) >= 1000;
const running = (run: HistoryRun, at: number) => run.start <= at && at <= run.start + run.ms;
const name = (agent: string) => `replay-${agent}`;
const text = (length: number | null) => "x".repeat(Math.max(1, length ?? 0));

function dispatchTime(event: HistoryEvent, run: HistoryRun) {
  if (event.script === null) {
    return Math.min(event.t, run.start);
  }
  const bound = scriptWait(event)
    ? run.start + run.ms - (event.callMs ?? 0)
    : event.t + (event.ms ?? 0);
  return Math.max(event.t, Math.min(run.start, bound));
}

function isWaiting(event: HistoryEvent) {
  if (event.script === null) {
    return "background" in event && event.background !== true;
  }
  return event.op === "spawn" && scriptWait(event);
}

const modelChanged = (event: { model: boolean; thinking: boolean }) =>
  event.model || event.thinking;
const liveGet = (event: HistoryEvent, live: boolean) =>
  event.op === "get" && event.wait === true && live;

function getCoverage(event: Extract<HistoryEvent, { op: "get" }>, live: boolean) {
  const awaitsReport = liveGet(event, live);
  if (event.verbose === true || (awaitsReport && Boolean(event.timeout))) {
    return "unsupported";
  }
  return awaitsReport ? "changed" : "direct";
}

function historicalCoverage(event: HistoryEvent, live: boolean) {
  if (event.op === "get") {
    return getCoverage(event, live);
  }
  if (event.op === "spawn") {
    return event.maxTurns === null ? "changed" : "unsupported";
  }
  if (event.op === "resume") {
    return resumeCoverage(event);
  }
  return event.op === "read_transcript" ? "unsupported" : "direct";
}

function resumeCoverage(event: Extract<HistoryEvent, { op: "resume" }>) {
  if (event.maxTurns !== null) {
    return "unsupported";
  }
  return modelChanged(event) || isWaiting(event) ? "changed" : "direct";
}

function recordDrops(event: HistoryEvent, dropped: Record<Drop, number>) {
  switch (event.op) {
    case "spawn": {
      dropped.agentType += Number(event.type !== null);
      break;
    }
    case "get": {
      dropped.timedWait += Number(event.timeout !== null);
      dropped.transcript += Number(event.verbose === true);
      return;
    }
    case "read_transcript": {
      dropped.transcript += 1;
      return;
    }
    case "resume": {
      break;
    }
    case "ask_parent":
    case "notify_parent":
    case "steer": {
      return;
    }
  }
  dropped.turnLimit += Number(event.maxTurns !== null);
  dropped.modelValue += Number(modelChanged(event));
}

function resumeCalls(
  event: Extract<HistoryEvent, { op: "resume" }>,
  to: string,
  model: ModelChoice,
): Array<Call> {
  return [
    ...(modelChanged(event) ? [{ action: "update", args: { name: to, model } } as const] : []),
    { action: "send", args: { to, message: text(event.promptChars), wait: isWaiting(event) } },
  ];
}

function spawnCall(
  event: Extract<HistoryEvent, { op: "spawn" }>,
  target: string,
  model: ModelChoice,
): Call {
  return {
    action: "spawn",
    args: {
      name: target,
      task: text(event.promptChars),
      wait: isWaiting(event),
      context: event.inheritContext === true ? "fork" : "fresh",
      ...(modelChanged(event) ? { model } : null),
    },
  };
}

function calls(
  event: HistoryEvent,
  target: string,
  live: boolean,
  model: ModelChoice,
): Array<Call> {
  switch (event.op) {
    case "spawn": {
      return [spawnCall(event, target, model)];
    }
    case "resume": {
      return resumeCalls(event, target, model);
    }
    case "steer": {
      return [{ action: "send", args: { to: target, message: text(event.messageChars) } }];
    }
    case "get": {
      return liveGet(event, live) ? [] : [{ action: "answer", args: { name: target } }];
    }
    case "ask_parent":
    case "notify_parent": {
      return [{ action: "send", args: { to: "main", message: text(event.messageChars) } }];
    }
    case "read_transcript": {
      return [];
    }
  }
  throw new Error("Unknown replay operation");
}

const isStart = ({ op }: HistoryEvent) => op === "spawn" || op === "resume";
const canPair = (event: HistoryEvent) =>
  isStart(event) && event.answer !== "refused" && event.answer !== "error";

function pairRuns(events: History["events"], runs: ReadonlyMap<string, Array<HistoryRun>>) {
  const next = new Map<string, number>();
  const scripts = new Map<number, RunScript>();
  for (const [id, event] of events.entries()) {
    const { agent } = event;
    if (agent === null || !canPair(event)) {
      continue;
    }
    const index = next.get(agent) ?? 0;
    const run = runs.get(agent)?.[index];
    if (run !== undefined) {
      next.set(agent, index + 1);
      scripts.set(id, { ...run, id, at: dispatchTime(event, run), resume: event.op === "resume" });
    }
  }
  return scripts;
}

const senderOf = ({ op, agent }: HistoryEvent) =>
  (op === "ask_parent" || op === "notify_parent") && agent !== null ? name(agent) : "main";

export function convert(history: History, model: ModelChoice = replayModel) {
  const steps: Array<Step> = [];
  const runs = Map.groupBy(
    history.runs.toSorted((a, b) => a.start - b.start),
    (run) => run.agent,
  );
  const scripts = pairRuns(history.events, runs);
  const stats = {
    calls: {
      spawn: 0,
      resume: 0,
      get: 0,
      steer: 0,
      notify_parent: 0,
      ask_parent: 0,
      read_transcript: 0,
    },
    coverage: { direct: 0, changed: 0, unsupported: 0 },
    dropped: drops(),
    unpairedStarts: 0,
    unpairedRuns: 0,
    missingTarget: 0,
    awaitReport: 0,
    historicalTimedWait: 0,
  };
  for (const [id, event] of history.events.entries()) {
    const candidates = runs.get(event.agent ?? "") ?? [];
    const live = candidates.some((run) => running(run, event.t));
    stats.calls[event.op] += 1;
    stats.coverage[historicalCoverage(event, live)] += 1;
    recordDrops(event, stats.dropped);
    if (event.op === "get" && liveGet(event, live)) {
      stats.awaitReport += 1;
      stats.historicalTimedWait += Number((event.timeout ?? 0) !== 0);
    }
    const script = scripts.get(id);
    if (isStart(event) && script === undefined) {
      stats.unpairedStarts += 1;
      continue;
    }
    if (event.agent === null) {
      stats.missingTarget += Number(event.op !== "read_transcript");
      continue;
    }
    for (const call of calls(event, name(event.agent), live, model)) {
      steps.push({ id, at: script?.at ?? event.t, call, sender: senderOf(event) });
    }
  }
  stats.unpairedRuns = history.runs.length - scripts.size;
  return {
    session: history.session,
    steps: steps.toSorted((a, b) => a.at - b.at),
    scripts: [...scripts.values()],
    stats,
  };
}

export type Plan = ReturnType<typeof convert>;

export function nominalPeak(scripts: Plan["scripts"]) {
  const edges = scripts.flatMap((run) =>
    run.ms === 0
      ? []
      : [
          { at: run.at, delta: 1 },
          { at: run.at + run.ms, delta: -1 },
        ],
  );
  let active = 0;
  let peak = 0;
  for (const edge of edges.toSorted((a, b) => a.at - b.at || a.delta - b.delta)) {
    active += edge.delta;
    peak = Math.max(peak, active);
  }
  return peak;
}
