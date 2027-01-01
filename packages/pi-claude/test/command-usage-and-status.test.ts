import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import process from "node:process";
import { Context, Effect, Layer } from "effect";
import type { Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import { createCommandRunner } from "../command-runtime";
import type { CommandNotice } from "../command-runtime";
import { formatModelStatus } from "../models";
import {
  blockedUntil,
  ClaudeUsageQueries,
  formatClaudeUsageStatus,
  inspectClaudeUsage,
} from "../sdk-usage";
import type { ClaudeUsageStatus, ClaudeUsageWindow, StartClaudeUsageQuery } from "../sdk-usage";
import {
  ClaudeSdkVersionSources,
  formatClaudeSdkVersionStatus,
  inspectClaudeSdkVersions,
} from "../sdk-version-status";
import { resolveClaudeExecutable, tooOldClaudeCode } from "../sdk/claude-executable";
import { createPlanLimitedRunner } from "../sdk/plan-limits";
import type { ModelObservation } from "../sdk/runner";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import {
  drain,
  modelFixture,
  requestFixture,
  resultMessage,
  streamEvent,
  contextFixture,
  sonnet,
  textDelta,
} from "./fixtures";
import { failureOf, runTurn } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import { withWorkspace } from "./support/workspace";

const localReset = new Date(Date.UTC(2030, 0, 1)).toLocaleString(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const reset = "2030-01-01T00:00:00.000Z";
const maxUsage = {
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 12.5, resets_at: reset },
    extra_usage: { is_enabled: false },
  },
};
const teamUsage = { subscription_type: "team", rate_limits_available: true, rate_limits: null };

function usageStatus(
  windows: ReadonlyArray<ClaudeUsageWindow>,
  extraUsageEnabled: boolean | null = null,
): ClaudeUsageStatus {
  return {
    subscriptionType: "max",
    rateLimitsAvailable: true,
    windows,
    reportedWindows: [],
    extraUsageEnabled,
  };
}

const usageNotice = (status: ClaudeUsageStatus): CommandNotice => ({
  text: formatClaudeUsageStatus(status),
  level: "info",
});

function usageQuery({
  start = () => undefined,
  readUsage = async () => teamUsage,
  close = async () => undefined,
}: {
  start?: () => void;
  readUsage?: () => Promise<Schema.Json>;
  close?: () => Promise<void>;
} = {}) {
  const calls: Array<string> = [];
  const open: StartClaudeUsageQuery = ({ signal }) => {
    calls.push("start");
    signal.addEventListener("abort", () => calls.push("abort"), { once: true });
    start();
    return {
      readUsage: async () => {
        calls.push("read");
        return readUsage();
      },
      close: async () => {
        calls.push(signal.aborted ? "close after abort" : "close before abort");
        await close();
      },
    };
  };
  return { calls, layer: ClaudeUsageQueries.fromStart(open) };
}

const released = ["start", "read", "abort", "close after abort"];

async function rejected(): Promise<never> {
  throw new Error("private fixture data");
}

class Generation extends Context.Service<Generation, number>()("command-test/Generation") {}

function generationLayer(allowRelease: Promise<void>, releaseStarted: () => void) {
  const acquired: Array<number> = [];
  const releasedGenerations: Array<number> = [];
  const finalize = [
    () =>
      Effect.promise(async () => {
        releaseStarted();
        await allowRelease;
      }),
    () => Effect.void,
  ];
  const layer = Layer.effect(
    Generation,
    Effect.acquireRelease(
      Effect.sync(() => {
        const generation = acquired.length + 1;
        acquired.push(generation);
        return generation;
      }),
      (generation) =>
        (finalize[generation - 1]?.() ?? Effect.void).pipe(
          Effect.andThen(
            Effect.sync(() => {
              releasedGenerations.push(generation);
            }),
          ),
        ),
    ),
  );
  return { layer, acquired, releasedGenerations };
}

function generationReport(entered: (generation: number) => void, delay: number) {
  return Effect.gen(function* () {
    const generation = yield* Generation;
    entered(generation);
    yield* Effect.sleep(delay);
    return generation;
  });
}

describe("Claude usage reports and command lifetime", () => {
  test.each([
    [0, "100"],
    [0.001, "100"],
    [0.0051, "99.99"],
    [12.3449, "87.66"],
    [12.3451, "87.65"],
    [23.45, "76.55"],
    [98.0002, "2"],
    [99.9949, "0.01"],
    [99.9951, "0"],
    [100, "0"],
  ] as const)(
    "shows remaining usage to at most two decimals for %s percent used",
    (usedPercent, remaining) => {
      expect(
        formatClaudeUsageStatus(usageStatus([{ name: "Fixture", usedPercent, resetsAt: null }])),
      ).toBe(`Fixture: ${remaining}% remaining, reset time unavailable`);
    },
  );

  test.each([
    "2030-01-01T01:00:00+01:00",
    "2030-01-01T09:00:00+09:00",
    "2029-12-31T19:00:00-05:00",
  ])("keeps row order and renders equivalent offset reset %s in local time", (offset) => {
    const rows = [
      { name: "Weekly", usedPercent: null, resetsAt: offset, ignored: "raw detail" },
      { name: "Current", usedPercent: 20, resetsAt: null },
      { name: "Other", usedPercent: null, resetsAt: null },
      { name: "UTC", usedPercent: 1.25, resetsAt: reset },
    ];
    expect(formatClaudeUsageStatus(usageStatus(rows, true))).toBe(
      [
        `Weekly: remaining usage unavailable, resets ${localReset}`,
        "Current: 80% remaining, reset time unavailable",
        "Other: remaining usage unavailable, reset time unavailable",
        `UTC: 98.75% remaining, resets ${localReset}`,
        "Extra usage: enabled",
      ].join("\n"),
    );
  });

  test("reports unavailable authentication before rows or billing, and treats an available empty report separately", () => {
    const rows = [{ name: "Fixture", usedPercent: 20, resetsAt: null }];
    expect(
      formatClaudeUsageStatus({ ...usageStatus(rows, true), rateLimitsAvailable: false }),
    ).toBe("Claude plan usage is unavailable for the current authentication method.");
    expect(formatClaudeUsageStatus({ ...usageStatus([], false), rateLimitsAvailable: false })).toBe(
      "Claude plan usage is unavailable for the current authentication method.",
    );
    expect(formatClaudeUsageStatus(usageStatus([], true))).toBe(
      "Claude returned no plan usage windows.",
    );
  });

  test("turns a Max account usage reply into one info notice after releasing the query", async () => {
    const query = usageQuery({ readUsage: async () => maxUsage });
    const runner = createCommandRunner(query.layer);
    const rendered: Array<CommandNotice> = [];
    try {
      const notice = await runner.report(inspectClaudeUsage(), (status) => {
        expect(query.calls).toStrictEqual(released);
        const result = usageNotice(status);
        rendered.push(result);
        return result;
      });
      const expected = {
        text: `Current session: 87.5% remaining, resets ${localReset}\nExtra usage: disabled`,
        level: "info",
      };
      expect(notice).toStrictEqual(expected);
      expect(rendered).toStrictEqual([expected]);
    } finally {
      await runner.dispose();
    }
    expect(query.calls).toStrictEqual(released);
  });

  test("acquires, reads, aborts and closes a successful Team query once", async () => {
    const query = usageQuery();
    await expect(
      Effect.runPromise(inspectClaudeUsage().pipe(Effect.provide(query.layer))),
    ).resolves.toStrictEqual({
      subscriptionType: "team",
      rateLimitsAvailable: true,
      windows: [],
      reportedWindows: [],
      extraUsageEnabled: null,
    });
    expect(query.calls).toStrictEqual(released);
  });

  test.each([
    [
      "start throws",
      {
        start: () => {
          throw new Error("private start data");
        },
      },
      "start",
      "Could not start a Claude session to read usage.",
      ["start"],
    ],
    [
      "read rejects",
      { readUsage: rejected },
      "read",
      "Claude did not return usage data.",
      released,
    ],
    [
      "reply is missing",
      { readUsage: async (): Promise<null> => null },
      "parse",
      "Claude returned usage data in a format pi-claude does not recognize.",
      released,
    ],
    [
      "reply is invalid",
      { readUsage: async () => ({ rate_limits_available: "not a boolean" }) },
      "parse",
      "Claude returned usage data in a format pi-claude does not recognize.",
      released,
    ],
    [
      "close rejects",
      { close: rejected },
      "close",
      "Could not close the Claude usage session. Restart Pi if `claude` keeps running.",
      released,
    ],
  ] as const)(
    "returns a single safe error without rendering usage when %s",
    async (_case, input, operation, text, calls) => {
      const query = usageQuery(input);
      const runner = createCommandRunner(query.layer);
      const failures: Array<unknown> = [];
      const render = vi.fn<typeof usageNotice>(usageNotice);
      try {
        const program = inspectClaudeUsage().pipe(
          Effect.tapError((error) => Effect.sync(() => failures.push(error))),
        );
        await expect(runner.report(program, render)).resolves.toStrictEqual({
          text,
          level: "error",
        });
        expect(failures).toMatchObject([
          { _tag: "ClaudeUsageInspectionError", operation, message: text },
        ]);
        expect(render).not.toHaveBeenCalled();
      } finally {
        await runner.dispose();
      }
      expect(query.calls).toStrictEqual(calls);
    },
  );

  test("matches both families of one exhausted window but not unrelated models", async () => {
    const query = usageQuery({
      readUsage: async () => ({
        ...teamUsage,
        rate_limits: {
          model_scoped: [{ display_name: "Opus and SONNET", utilization: 100, resets_at: reset }],
        },
      }),
    });
    const plan = async (model: string) =>
      Effect.runPromise(blockedUntil(model).pipe(Effect.provide(query.layer)));
    await expect(plan("claude-opus-5-6")).resolves.toBe(1_893_456_000_000);
    await expect(plan("claude-sonnet-5-6")).resolves.toBe(1_893_456_000_000);
    await expect(plan("claude-haiku-5-5")).resolves.toBe(0);
    await expect(plan("claude-fable-5-2")).resolves.toBe(0);
  });

  test("aborts usage at ten seconds and bounds close at ten more seconds", async () => {
    const read = Promise.withResolvers<never>();
    const close = Promise.withResolvers<undefined>();
    const query = usageQuery({
      readUsage: async () => read.promise,
      close: async () => close.promise,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const usage = yield* Effect.forkChild(
          inspectClaudeUsage().pipe(Effect.provide(query.layer), Effect.flip),
        );
        yield* TestClock.adjust(9999);
        expect(query.calls).toStrictEqual(["start", "read"]);
        expect(usage.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(query.calls).toStrictEqual(released);
        yield* TestClock.adjust(9999);
        expect(usage.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(usage.pollUnsafe()).toMatchObject({
          _tag: "Success",
          value: {
            _tag: "ClaudeUsageTimeoutError",
            message: "Timed out after 10s waiting for Claude usage.",
          },
        });
        expect(query.calls).toStrictEqual(released);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("disposing a pending usage command aborts and closes it without yielding a notice", async () => {
    const reading = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<typeof maxUsage>();
    const query = usageQuery({
      readUsage: async () => {
        reading.resolve(undefined);
        return response.promise;
      },
    });
    const runner = createCommandRunner(query.layer);
    const render = vi.fn<typeof usageNotice>(usageNotice);
    const report = runner.report(inspectClaudeUsage(), render);
    try {
      await reading.promise;
      expect(query.calls).toStrictEqual(["start", "read"]);
      await runner.dispose();
      await expect(report).resolves.toBeUndefined();
      expect(render).not.toHaveBeenCalled();
      expect(query.calls).toStrictEqual(released);
    } finally {
      response.resolve(maxUsage);
      await Promise.allSettled([report, runner.dispose()]);
    }
  });

  test("new reports finish on a fresh generation while interrupted reports are still releasing the old one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const releaseStarted = Promise.withResolvers<undefined>();
    const allowRelease = Promise.withResolvers<undefined>();
    const { layer, acquired, releasedGenerations } = generationLayer(allowRelease.promise, () => {
      releaseStarted.resolve(undefined);
    });
    const runner = createCommandRunner(layer);
    const oldA = Promise.withResolvers<number>();
    const oldB = Promise.withResolvers<number>();
    const newEntered = Promise.withResolvers<number>();
    const render = vi.fn<(generation: number) => CommandNotice>((generation) => ({
      text: `Generation ${generation}`,
      level: "info",
    }));
    const a = runner.report(generationReport(oldA.resolve, 3_600_000), render);
    const b = runner.report(generationReport(oldB.resolve, 3_600_000), render);
    try {
      await expect(Promise.all([oldA.promise, oldB.promise])).resolves.toStrictEqual([1, 1]);
      const disposing = runner.dispose();
      try {
        await releaseStarted.promise;
        const fresh = runner.report(generationReport(newEntered.resolve, 30), render);
        await expect(Promise.race([newEntered.promise, fresh])).resolves.toBe(2);
        await vi.advanceTimersByTimeAsync(30);
        await expect(fresh).resolves.toStrictEqual({ text: "Generation 2", level: "info" });
        expect(acquired).toStrictEqual([1, 2]);
        expect(releasedGenerations).toStrictEqual([]);

        const typed = new Error("typed report failed");
        const defect = new Error("report defect");
        await expect(
          runner.report(Generation.pipe(Effect.andThen(Effect.fail(typed))), render),
        ).resolves.toStrictEqual({
          text: "typed report failed",
          level: "error",
        });
        await expect(
          runner.report(Generation.pipe(Effect.andThen(Effect.die(defect))), render),
        ).rejects.toBe(defect);
      } finally {
        allowRelease.resolve(undefined);
        await disposing;
      }
      await expect(Promise.all([a, b])).resolves.toStrictEqual([undefined, undefined]);
      expect(render.mock.calls).toStrictEqual([[2]]);
      await runner.dispose();
      await runner.dispose();
      expect(acquired).toStrictEqual([1, 2]);
      expect(releasedGenerations).toStrictEqual([1, 2]);
    } finally {
      allowRelease.resolve(undefined);
      await Promise.allSettled([a, b, runner.dispose()]);
      vi.useRealTimers();
    }
  });
});

const versionReads = {
  readSdkPackageMetadata: async () => '{"version":"0.3.358","claudeCodeVersion":"2.1.317"}',
  readClaudePath: () => "/offline/claude",
};

describe("Claude model and version status", () => {
  test.each([
    [
      "2.1.200 (Claude Code)",
      "2.1.200",
      true,
      false,
      `Agent SDK: 0.3.358
Claude Code path: /offline/claude
Installed Claude Code: 2.1.200 (minimum 2.1.317)
Claude Code expected by the Agent SDK: 2.1.317
Claude Code is too old: run \`claude update\`.
The Agent SDK bundle is not older than the installed Claude Code.`,
    ],
    [
      "2.1.316 (Claude Code)",
      "2.1.316",
      true,
      false,
      `Agent SDK: 0.3.358
Claude Code path: /offline/claude
Installed Claude Code: 2.1.316 (minimum 2.1.317)
Claude Code expected by the Agent SDK: 2.1.317
Claude Code is too old: run \`claude update\`.
The Agent SDK bundle is not older than the installed Claude Code.`,
    ],
    [
      "2.1.317 (Claude Code)",
      "2.1.317",
      false,
      false,
      `Agent SDK: 0.3.358
Claude Code path: /offline/claude
Installed Claude Code: 2.1.317 (minimum 2.1.317)
Claude Code expected by the Agent SDK: 2.1.317
The Agent SDK bundle is not older than the installed Claude Code.`,
    ],
    [
      "2.1.318 (Claude Code)",
      "2.1.318",
      false,
      true,
      `Agent SDK: 0.3.358
Claude Code path: /offline/claude
Installed Claude Code: 2.1.318 (minimum 2.1.317)
Claude Code expected by the Agent SDK: 2.1.317
The installed Claude Code is newer. Update the pinned Agent SDK and npmDepsHash.`,
    ],
    [
      "99.0.0 (Claude Code)",
      "99.0.0",
      false,
      true,
      `Agent SDK: 0.3.358
Claude Code path: /offline/claude
Installed Claude Code: 99.0.0 (minimum 2.1.317)
Claude Code expected by the Agent SDK: 2.1.317
The installed Claude Code is newer. Update the pinned Agent SDK and npmDepsHash.`,
    ],
  ] as const)(
    "reports the version status for %s",
    async (stdout, installedClaudeCode, belowMinimum, updateSuggested, text) => {
      const reads = { ...versionReads, readInstalledClaudeVersion: async () => stdout };
      const original = { ...reads };
      const status = await Effect.runPromise(
        inspectClaudeSdkVersions().pipe(Effect.provide(ClaudeSdkVersionSources.fromReads(reads))),
      );
      expect(status).toStrictEqual({
        agentSdk: "0.3.358",
        expectedClaudeCode: "2.1.317",
        claudePath: "/offline/claude",
        minimumClaudeCode: "2.1.317",
        installedClaudeCode,
        belowMinimum,
        updateSuggested,
      });
      const originalStatus = { ...status };
      expect(formatClaudeSdkVersionStatus(status)).toBe(text);
      expect(status).toStrictEqual(originalStatus);
      expect(reads).toStrictEqual(original);
    },
  );

  test("returns a safe error notice instead of rendering status when Claude Code is missing", async () => {
    const rendererCalls: Array<unknown> = [];
    const command = createCommandRunner(
      ClaudeSdkVersionSources.fromReads({
        readSdkPackageMetadata: versionReads.readSdkPackageMetadata,
        readInstalledClaudeVersion: async () => {
          throw Object.assign(new Error("offline fixture executable not found"), {
            code: "ENOENT",
          });
        },
      }),
    );
    try {
      await expect(
        command.report(inspectClaudeSdkVersions(), (status) => {
          rendererCalls.push(status);
          return { text: "unexpected successful status", level: "info" };
        }),
      ).resolves.toStrictEqual({
        text: "Claude Code (`claude`) was not found. Install it or set `PI_CLAUDE_PATH`.",
        level: "error",
      });
      expect(rendererCalls).toStrictEqual([]);
    } finally {
      await command.dispose();
    }
  });

  test("a completed Opus turn supplies the exact requested selector and observed canonical model for status", async () => {
    await withWorkspace(async ({ root }) => {
      const start = streamEvent({
        type: "message_start",
        message: { id: "msg_opus", model: "claude-opus-5-5", usage: { input_tokens: 3 } },
      });
      const result = resultMessage({
        modelUsage: {
          opus: {
            canonicalModel: "claude-opus-5-5",
            contextWindow: 1_000_000,
            maxOutputTokens: 128_000,
          },
          "claude-opus-5-6": { contextWindow: 500_000, maxOutputTokens: 32_000 },
        },
      });
      const originalFrames = structuredClone([start, result]);
      const sdk = scriptedQuery({ steps: [() => start, () => result] });
      const observations: Array<ModelObservation> = [];
      const run = createPlanLimitedRunner({
        runSdkQuery: sdk.runSdkQuery,
        claudeExecutable: `${root}/no-claude`,
        sdkEnvironment: {},
        allowExtraUsage: () => false,
        usageLookup: () => Effect.die(new Error("unexpected plan usage lookup")),
        usageLimitObserver: () => {
          throw new Error("unexpected plan limit");
        },
        modelObserver: (observation) => {
          observations.push(observation);
        },
      });
      const request = requestFixture();
      const model = modelFixture({ id: "claude-opus-5-6" });
      const original = structuredClone({ request, model });
      await expect(drain(run(request, model))).resolves.toStrictEqual([
        { type: "usage", usage: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { type: "done", reason: "stop" },
      ]);
      expect(sdk.calls.map(({ options }) => options?.model)).toStrictEqual(["claude-opus-5-6"]);
      expect(observations).toStrictEqual([
        {
          selector: "claude-opus-5-6",
          canonicalModel: "claude-opus-5-5",
          contextWindow: 1_000_000,
          maxOutputTokens: 128_000,
        },
      ]);
      const observed = new Map(
        observations.map(({ selector, canonicalModel }) => [selector, canonicalModel]),
      );
      expect(formatModelStatus(observed)).toBe(`Models:
  claude-sonnet-5-6 → sonnet → not observed yet
  claude-opus-5-6 → opus → claude-opus-5-5
  claude-fable-5-2 → fable → not observed yet
  claude-haiku-5-5 → haiku → not observed yet`);
      expect([start, result]).toStrictEqual(originalFrames);
      expect({ request, model }).toStrictEqual(original);
    });
  });
});

async function file(path: string, mode: number) {
  await writeFile(path, "not a program\n");
  await chmod(path, mode);
}

const old = "02.01.0316 trailing text";
const init = (claude_code_version: unknown) => ({
  type: "system",
  subtype: "init",
  claude_code_version,
});

function queryAfter(frame: object) {
  return scriptedQuery({
    steps: [() => frame, () => textDelta("later text"), () => resultMessage()],
  });
}

const publicError =
  "Claude Code 2.1.316 is too old; 2.1.317 or newer is required. Run `claude update`.";

describe("Claude executable selection and admission", () => {
  test("uses the old executable override only when the new override is absent", async () => {
    await withWorkspace(async ({ cwd }) => {
      const oldPath = join(cwd, "legacy");
      const newPath = join(cwd, "modern");
      await Promise.all([file(oldPath, 0o700), file(newPath, 0o755)]);
      const legacyEnv = { PATH: "", PI_CLAUDE_SDK_CLAUDE_PATH: oldPath };
      const cases = [
        [legacyEnv, oldPath],
        [{ PATH: "", PI_CLAUDE_PATH: oldPath }, oldPath],
        [{ ...legacyEnv, PI_CLAUDE_PATH: undefined }, oldPath],
        [{ ...legacyEnv, PI_CLAUDE_PATH: newPath }, newPath],
        [{ ...legacyEnv, PI_CLAUDE_PATH: "" }, undefined],
        [{ ...legacyEnv, PI_CLAUDE_PATH: "0" }, undefined],
        [{ ...legacyEnv, PI_CLAUDE_PATH: join(cwd, "missing") }, undefined],
      ] as const;
      for (const [source, expected] of cases) {
        const env = Object.freeze({ ...source });
        expect(resolveClaudeExecutable(env, "darwin")).toBe(expected);
        expect(env).toStrictEqual(source);
      }
    });
  });

  test("requires a runnable file, searching PATH in order only for a blank or absent override", async () => {
    await withWorkspace(async ({ cwd }) => {
      const missing = join(cwd, "missing");
      const folders = ["directory", "public", "private", "first", "last"].map((name) =>
        join(cwd, name),
      );
      await Promise.all(folders.map(async (path) => mkdir(path)));
      const directory = join(cwd, "directory", "claude");
      const publicFile = join(cwd, "public", "claude");
      const privateFile = join(cwd, "private", "claude");
      const first = join(cwd, "first", "claude");
      const last = join(cwd, "last", "claude");
      const realFile = join(cwd, "target");
      await Promise.all([
        mkdir(directory),
        file(publicFile, 0o644),
        file(privateFile, 0o600),
        file(realFile, 0o700),
        file(last, 0o755),
      ]);
      await symlink(realFile, first);
      const path = ["", missing, ...folders, ""].join(delimiter);
      const rows = [
        [{ PATH: path }, first],
        [{ PATH: [join(cwd, "last"), join(cwd, "first")].join(delimiter) }, last],
        [{ PATH: path, PI_CLAUDE_PATH: " \t " }, first],
        [{ PATH: path, PI_CLAUDE_PATH: ` ${last}\t` }, last],
        [{ PATH: "", PI_CLAUDE_PATH: ` ${first} ` }, first],
        [{ PATH: path, PI_CLAUDE_PATH: missing }, undefined],
        [{ PATH: path, PI_CLAUDE_PATH: directory }, undefined],
        [{ PATH: path, PI_CLAUDE_PATH: publicFile }, undefined],
        [{ PATH: path, PI_CLAUDE_PATH: privateFile }, undefined],
        [{ PATH: [missing, ...folders.slice(0, 3)].join(delimiter) }, undefined],
        [{ PATH: "" }, undefined],
        [{ PATH: delimiter }, undefined],
        [{}, undefined],
      ] as const;
      for (const [source, expected] of rows) {
        const env = Object.freeze({ ...source });
        expect(resolveClaudeExecutable(env, "darwin")).toBe(expected);
        expect(env).toStrictEqual(source);
      }
    });
  });

  test("ignores empty PATH components even with a runnable file in the working directory", async () => {
    await withWorkspace(async ({ cwd }) => {
      await file(join(cwd, "claude"), 0o700);
      const originalDirectory = process.cwd();
      try {
        process.chdir(cwd);
        expect(resolveClaudeExecutable({ PATH: delimiter }, "darwin")).toBeUndefined();
        expect(resolveClaudeExecutable({ PATH: "" }, "darwin")).toBeUndefined();
        expect(resolveClaudeExecutable({ PATH: "." }, "darwin")).toBe("claude");
      } finally {
        process.chdir(originalDirectory);
      }
    });
  });

  test("on Windows ranks PATH directory before case-insensitive PATHEXT and does not need execute bits", async () => {
    await withWorkspace(async ({ cwd }) => {
      const first = join(cwd, "first");
      const second = join(cwd, "second");
      const third = join(cwd, "third");
      await Promise.all([mkdir(first), mkdir(second), mkdir(third)]);
      const cmd = join(first, "claude.cmd");
      const exe = join(first, "claude.exe");
      const com = join(second, "claude.com");
      const thirdCmd = join(third, "claude.cmd");
      const thirdBat = join(third, "claude.bat");
      const bat = join(second, "claude.bat");
      const secondExe = join(second, "claude.exe");
      const secondCmd = join(second, "claude.cmd");
      await Promise.all([
        file(cmd, 0o644),
        file(exe, 0o644),
        file(com, 0o644),
        file(thirdCmd, 0o644),
        file(thirdBat, 0o644),
        file(bat, 0o644),
        file(secondExe, 0o644),
        file(secondCmd, 0o644),
        file(join(first, "claude.bat"), 0o644),
        file(join(first, "claude"), 0o644),
        mkdir(join(third, "claude.exe")),
      ]);
      const last = join(cwd, "cmd-only");
      await mkdir(last);
      const lastCmd = join(last, "claude.cmd");
      await file(lastCmd, 0o644);
      const path = [third, first, second].join(delimiter);

      const rows = [
        [{ PATH: first, PATHEXT: ".EXE;.CMD" }, exe],
        [{ PATH: first, PATHEXT: ".CmD;.eXe" }, cmd],
        [{ PATH: path, PATHEXT: ".EXE;.CMD" }, thirdCmd],
        [{ PATH: path, PATHEXT: ".EXE" }, exe],
        [{ PATH: [second, first].join(delimiter) }, com],
        [{ PATH: first }, exe],
        [{ PATH: third }, thirdBat],
        [{ PATH: last }, lastCmd],
        [{ PATH: last, PATHEXT: ".COM;.EXE;.BAT" }, undefined],
        [{ PATH: path, PI_CLAUDE_PATH: com }, com],
        [{ PATH: path, PATHEXT: "" }, undefined],
        [{ PATH: first, PATHEXT: ";.EXE;" }, exe],
      ] as const;
      for (const [source, expected] of rows) {
        const env = Object.freeze({ ...source });
        expect(resolveClaudeExecutable(env, "win32")).toBe(expected);
        expect(env).toStrictEqual(source);
      }
    });
  });
  test("rejects padded old init before pulling later text and shows only the normalized version", async () => {
    const sdk = queryAfter(init(old));
    const options = { claudeExecutable: "/offline/no-claude", sdkEnvironment: { PATH: "" } };
    const failure = failureOf(await runTurn(sdk.runSdkQuery, undefined, options));
    expect(failure).toMatchObject({
      _tag: "SdkQueryError",
      operation: "iterate",
      reason: { _tag: "ClaudeCodeTooOld", version: "2.1.316" },
    });
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.returns).toStrictEqual([{ query: 0, aborted: true }]);

    const fresh = queryAfter(init(old));
    await withStderr(async (writes) => {
      const events = await drain(
        createAgentSdkStream({
          model: sonnet,
          context: contextFixture({ messages: [{ role: "user", content: "offline request" }] }),
          options: {},
          run: createClaudeAgentSdkRunner({ ...options, runSdkQuery: fresh.runSdkQuery }),
        }),
      );
      expect(events.map((event) => event.type)).toStrictEqual(["start", "error"]);
      expect(events.at(-1)).toMatchObject({
        type: "error",
        reason: "error",
        error: { content: [], errorMessage: publicError, stopReason: "error" },
      });
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkQueryError","operation":"iterate"}\n',
      ]);
    });
  });

  test.each(["1.4.999", "2.0.999", "2.1.99", "2.1.316"])(
    "rejects numerically older init %s",
    (version) => {
      expect(tooOldClaudeCode(init(version))).toBe(version);
    },
  );

  test.each([
    ["minimum", init("2.1.317")],
    ["higher patch", init("2.1.318")],
    ["higher four-digit patch", init("2.1.1000")],
    ["higher major", init("3.0.0")],
    ["higher two-digit major", init("10.0.0")],
    ["higher minor", init("2.2.0")],
    ["short version", init("2.1")],
    ["unsafe component", init("0.9007199254740992.0")],
    [
      "progress reporting an old version",
      { type: "tool_progress", subtype: "init", claude_code_version: old },
    ],
    [
      "other system subtype reporting an old version",
      { type: "system", subtype: "status", claude_code_version: old },
    ],
    ["non-string version", init([old])],
  ] as const)("preserves later text and completes after %s", async (_case, frame) => {
    const { runSdkQuery } = queryAfter(frame);
    await expect(
      runTurn(runSdkQuery, undefined, {
        claudeExecutable: "/offline/no-claude",
        sdkEnvironment: { PATH: "" },
      }),
    ).resolves.toStrictEqual([
      { type: "text_delta", text: "later text" },
      { type: "done", reason: "stop" },
    ]);
  });
});
