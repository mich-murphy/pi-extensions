import { afterEach, describe, expect, test, vi } from "vitest";
import { runAttempts } from "../evals/attempts.ts";
import { networkGate } from "../evals/network.ts";
import type { TrialResult } from "../evals/result.ts";

const url = "https://probe.example.test/";
const trial = {
  task: "pr-1",
  run: 2,
  seconds: 1,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
  models: [],
};
const infraError = { ...trial, outcome: "error", infra: true, retries: 2, webCalls: 1 } as const;
const infraTimeout = { ...trial, outcome: "timeout", infra: true, retries: 1 } as const;
const limited = { ...infraError, usageLimit: true, reason: "Monthly allowance reached" } as const;

function scriptedAttempts(...outcomes: ReadonlyArray<TrialResult>) {
  return vi.fn<(index: number) => Promise<TrialResult>>(async (index) => {
    const result = outcomes[index - 1];
    if (result === undefined) {
      throw new Error(`Unexpected attempt ${index}`);
    }
    return result;
  });
}

function scriptedProbe(...responses: ReadonlyArray<boolean>) {
  const remaining = responses.values();
  return vi.fn<(url: string, stop: AbortSignal) => Promise<boolean>>(
    async () => remaining.next().value ?? false,
  );
}

describe("infrastructure reruns", () => {
  test("returns only the third outcome after two infrastructure failures and adds Pi retries and web calls", async () => {
    const graded = { ...trial, seconds: 3, outcome: "fail", retries: 4, webCalls: 3 } as const;
    const run = scriptedAttempts(infraError, infraTimeout, graded);
    const save = vi.fn<(trial: TrialResult) => Promise<void>>();
    const final = { ...graded, attempts: 3, retries: 7, webCalls: 4 };
    await expect(runAttempts(run, save)).resolves.toStrictEqual(final);
    expect(save.mock.calls).toStrictEqual([[final]]);
    expect(run.mock.calls).toStrictEqual([[1], [2], [3]]);
  });

  test("stops after three infrastructure failures", async () => {
    const run = scriptedAttempts(infraTimeout, infraError, infraTimeout);
    const save = vi.fn<(trial: TrialResult) => Promise<void>>();
    await expect(runAttempts(run, save)).resolves.toStrictEqual({
      ...infraTimeout,
      attempts: 3,
      retries: 4,
      webCalls: 1,
    });
    expect(run.mock.calls).toStrictEqual([[1], [2], [3]]);
  });

  test("saves the final attempt and signals a run-wide stop after three usage limits", async () => {
    const run = scriptedAttempts(limited, limited, limited);
    const save = vi.fn<(trial: TrialResult) => Promise<void>>();
    await expect(runAttempts(run, save)).rejects.toThrow(
      "Stopping the eval: pr-1 #2 hit a provider usage limit on all 3 attempts",
    );
    expect(save.mock.calls).toStrictEqual([[{ ...limited, attempts: 3, retries: 6, webCalls: 3 }]]);
    expect(run.mock.calls).toStrictEqual([[1], [2], [3]]);
  });

  test("does not stop the whole run after mixed infrastructure faults ending in a usage limit", async () => {
    const save = vi.fn<(trial: TrialResult) => Promise<void>>();
    const run = scriptedAttempts(infraTimeout, limited, limited);
    await expect(runAttempts(run, save)).resolves.toMatchObject({ usageLimit: true, attempts: 3 });
  });

  test.each(["pass", "fail", "timeout", "error"] as const)(
    "does not rerun a non-infra %s",
    async (outcome) => {
      const result = { ...trial, outcome };
      const run = scriptedAttempts(result);
      const save = vi.fn<(trial: TrialResult) => Promise<void>>();
      await expect(runAttempts(run, save)).resolves.toStrictEqual({
        ...result,
        attempts: 1,
        retries: 0,
        webCalls: 0,
      });
      expect(run.mock.calls).toStrictEqual([[1]]);
    },
  );
});

describe("network gate", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("shares the wait between workers and logs only when waiting starts and ends", async () => {
    vi.useFakeTimers({ fakeNodeBuiltins: true });
    const probe = scriptedProbe(false, false, true);
    const log = vi.fn<(line: string) => void>();
    const gate = networkGate(url, log, probe);
    const stop = new AbortController().signal;
    const resumed = vi.fn<() => void>();
    const first = gate.wait(stop).then(resumed);
    const second = gate.wait(stop).then(resumed);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(probe.mock.calls).toStrictEqual([[url, stop]]);
    expect(log.mock.calls).toStrictEqual([[expect.stringContaining("waiting")]]);
    expect(resumed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(probe).toHaveBeenCalledTimes(3);
    await Promise.all([first, second]);
    expect(resumed).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toStrictEqual([
      [expect.stringContaining("waiting")],
      [expect.stringContaining("resuming")],
    ]);
  });

  test("does not continue waiting after an interrupt", async () => {
    vi.useFakeTimers();
    const probe = scriptedProbe(false);
    const log = vi.fn<(line: string) => void>();
    const stop = new AbortController();
    const waiting = networkGate(url, log, probe).wait(stop.signal);
    await vi.advanceTimersByTimeAsync(0);
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  test("remembers a probe failure even if the network recovers before the agent stops", async () => {
    vi.useFakeTimers();
    const probe = scriptedProbe(false, true);
    const watch = networkGate(url, vi.fn<(line: string) => void>(), probe).watch(
      new AbortController().signal,
    );
    expect(watch.wasDown()).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(watch.wasDown()).toBe(true);
    watch.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
