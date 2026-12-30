import { readFileSync } from "node:fs";
import { stdout } from "node:process";
import { convert, nominalPeak } from "./convert.ts";
import { readHistory } from "./history.ts";

function totals<Key extends string>(rows: ReadonlyArray<Record<Key, number>>) {
  const counts = new Map<Key, number>();
  for (const row of rows) {
    for (const key in row) {
      counts.set(key, (counts.get(key) ?? 0) + row[key]);
    }
  }
  return Object.fromEntries(counts);
}

export function summarize(input: string) {
  const { sessions, records } = readHistory(input);
  const plans = sessions.map((history) => convert(history));
  const figures = plans.map(({ stats }) => stats);
  const timings = new Map<number, number>();
  for (const plan of plans) {
    const peak = nominalPeak(plan.scripts);
    timings.set(peak, (timings.get(peak) ?? 0) + 1);
  }
  return {
    bytes: Buffer.byteLength(input),
    sessions: sessions.length,
    records,
    calls: totals(figures.map(({ calls }) => calls)),
    coverage: totals(figures.map(({ coverage }) => coverage)),
    dropped: totals(figures.map(({ dropped }) => dropped)),
    conversion: totals(
      figures.map(
        ({ unpairedStarts, unpairedRuns, missingTarget, awaitReport, historicalTimedWait }) => ({
          unpairedStarts,
          unpairedRuns,
          missingTarget,
          awaitReport,
          historicalTimedWait,
        }),
      ),
    ),
    runs: totals(sessions.map(({ runs }) => ({ recorded: runs.length }))),
    scripted: totals(plans.map(({ scripts }) => ({ paired: scripts.length }))),
    commands: totals(plans.flatMap(({ steps }) => steps.map(({ call }) => ({ [call.action]: 1 })))),
    peakHistogram: Object.fromEntries(timings),
    selected: plans
      .filter(({ session }) => session === 25 || session === 74)
      .map((plan) => ({
        session: plan.session,
        peak: nominalPeak(plan.scripts),
        runs: plan.scripts.length,
      })),
    sessionPeaks: plans.map(({ session, scripts }) => ({ session, peak: nominalPeak(scripts) })),
  };
}

if (import.meta.main) {
  const { sessionPeaks, ...counts } = summarize(readFileSync(0, "utf8"));
  stdout.write(`${JSON.stringify(process.argv.includes("--peaks") ? sessionPeaks : counts)}\n`);
}
