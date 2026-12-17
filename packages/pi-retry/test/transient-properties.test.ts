import assert from "node:assert/strict";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  floats,
  integers,
  just,
  oneOf,
  record,
  sampledFrom,
  text,
  weightedBooleans,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { USAGE_LIMIT_CHANNEL } from "../../shared/usage-limit";
import { registerRetry } from "../retry";
import type { RetrySettingsInput, TransientSettings } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";

const RETRY_TYPE = "retry";
const MINUTE = 60_000;
const settings = propertySettings(200);

type Mode = ExtensionContext["mode"];

const MODES = ["tui", "rpc", "print", "json"] as const satisfies ReadonlyArray<Mode>;

const SCHEDULING_MODES: ReadonlySet<Mode> = new Set(["tui", "rpc"]);

const TRANSIENT_MESSAGES = [
  "Connection error.",
  "terminated",
  "fetch failed",
  "Our servers are currently overloaded. Please try again later.",
  "OpenAI Responses stream ended before a terminal response event",
  "Claude Code stopped with an error but did not say why.",
  "Claude Code failed to start with an unexpected error.",
] as const;

const TICKS = [
  "due",
  "busy-until-expiry",
  "busy-past-expiry",
  "busy-then-idle-past-expiry",
] as const;
const EVENTS = [
  "none",
  "none",
  "extension",
  "completed",
  "rpc",
  "interactive",
  "tree",
  "shutdown",
] as const;

type Step = {
  jump: number;
  event: (typeof EVENTS)[number];
  error: string;
  tick: (typeof TICKS)[number];
};

type Plan = { delaysMinutes: ReadonlyArray<number>; maxAttempts: number; windowMinutes: number };
type StreakModel = { startedAt: number; attempts: number };

function expectedOutcome(plan: Plan, now: number, streak?: StreakModel) {
  const startedAt = streak?.startedAt ?? now;
  const attempt = (streak?.attempts ?? 0) + 1;
  const delay = plan.delaysMinutes.at(attempt - 1) ?? plan.delaysMinutes.at(-1);
  assert.ok(delay !== undefined);
  const resetsAt = now + delay * MINUTE;
  const expiresAt = startedAt + plan.windowMinutes * MINUTE;
  const attemptCap = attempt > plan.maxAttempts;
  const windowCap = resetsAt > expiresAt;
  return {
    startedAt,
    attempt,
    resetsAt,
    expiresAt,
    attemptCap,
    windowCap,
    gaveUp: attemptCap || windowCap,
  };
}

function setup(transient: Plan, mode: Mode) {
  const pi = fakePi(mode, { piRetry: { transient } });
  registerRetry(pi.pi, pi.deps);

  return pi;
}

function failOnce(pi: ReturnType<typeof setup>, at: number, error: string): string {
  pi.advanceTo(at);
  const before = pi.notifications.length;
  pi.startRun();

  const result = settleError(pi, error);
  assert.deepEqual(result, result === undefined ? undefined : omitted("a"));

  assert.equal(pi.notifications.length, before + 1);
  const message = pi.notifications[before]?.message ?? "";
  assert.equal(result === undefined, message.includes("persists"), "omit only when scheduled");

  return message;
}

function assertNeverSchedules(plan: Plan, mode: Mode, steps: ReadonlyArray<Step>): void {
  const pi = setup(plan, mode);
  let at = 0;

  for (const { jump, error } of steps) {
    at += jump * MINUTE;
    pi.advanceTo(at);
    pi.startRun();
    assert.equal(
      pi.settle("error", [userEntry("u"), assistantEntry("a", "error", error)]),
      undefined,
    );
  }

  assert.equal(pi.timerCount(), 0, `${mode} mode never schedules`);
  assert.deepEqual(pi.notifications, []);
  assert.deepEqual(pi.sent, []);
  assert.deepEqual(pi.stderr, []);
  assert.deepEqual(pi.appended, []);
}

function omitted(id: string) {
  return { entries: [{ type: "context_edit", targetId: id, replacement: null }] };
}

function settleError(pi: Host, error: string = TRANSIENT_MESSAGES[0]) {
  return pi.settle("error", [userEntry("u"), assistantEntry("a", "error", error)]);
}

const scheduleLabels = [
  ...MODES,
  "repeat-last-custom",
  "attempt-only-cap",
  "window-only-cap",
  "equal-window",
  "fractional-before-due",
  "expiry-equality",
  "gives-up-while-busy",
  "success-reset-after-retry",
  "rpc-reset-after-retry",
  "shutdown-reset-after-retry",
  "extension-keeps-after-retry",
] as const;
type ScheduleHit = Hit<(typeof scheduleLabels)[number]>;
type Host = ReturnType<typeof setup>;
type Due = ReturnType<typeof expectedOutcome>;

const resetEvents = {
  none: () => undefined,
  extension: (pi: Host) => pi.input("extension"),
  completed: (pi: Host) => {
    pi.startRun();
    assert.equal(pi.settle("completed", []), undefined);
  },
  rpc: (pi: Host) => pi.input("rpc"),
  interactive: (pi: Host) => pi.input("interactive"),
  tree: (pi: Host) => {
    pi.navigateTree();
  },
  shutdown: (pi: Host) => {
    pi.shutdown();
  },
};

function markSchedule(hit: ScheduleHit, plan: Plan, want: Due): void {
  if (want.attemptCap && !want.windowCap) {
    hit("attempt-only-cap");
  }
  if (want.windowCap && !want.attemptCap) {
    hit("window-only-cap");
  }
  if (want.gaveUp) {
    return;
  }
  if (want.attempt > plan.delaysMinutes.length) {
    hit("repeat-last-custom");
  }
  if (want.resetsAt === want.expiresAt) {
    hit("equal-window");
  }
}

function markReset(hit: ScheduleHit, streak: StreakModel | undefined, event: Step["event"]): void {
  if (streak === undefined) {
    return;
  }
  if (event === "completed") {
    hit("success-reset-after-retry");
  }
  if (event === "rpc") {
    hit("rpc-reset-after-retry");
  }
  if (event === "shutdown") {
    hit("shutdown-reset-after-retry");
  }
  if (event === "extension") {
    hit("extension-keeps-after-retry");
  }
}

function assertScheduleNotice(message: string, want: Due): void {
  const { attempt, gaveUp, resetsAt } = want;
  assert.equal(
    message,
    gaveUp
      ? `Provider error persists after ${attempt - 1} automatic retries. Send a message to continue.`
      : `Provider error. Pi will retry at t+${resetsAt / MINUTE}m (attempt ${attempt}); \`/retry off\` cancels.`,
  );
}

function checkSubmission(
  pi: Host,
  want: Pick<Due, "resetsAt" | "expiresAt" | "attempt">,
  tick: Step["tick"],
  hit?: ScheduleHit,
): number {
  const { resetsAt, expiresAt, attempt } = want;
  const before = pi.sent.length;
  pi.advanceTo(resetsAt - 1);
  assert.equal(pi.sent.length, before, "no retry before the modeled due time");
  assert.equal(pi.timerCount(), 1);

  if (tick.startsWith("busy")) {
    pi.setIdle(false);
    pi.advanceTo(resetsAt);
    assert.equal(pi.sent.length, before, "no retry during a busy tick");
  }

  const launchAt = tick === "due" ? resetsAt : expiresAt + Number(tick.endsWith("past-expiry"));
  pi.setIdle(tick !== "busy-past-expiry");
  pi.advanceTo(launchAt);
  pi.setIdle(true);
  const inWindow = launchAt <= expiresAt;
  assert.deepEqual(
    pi.sent.slice(before),
    inWindow
      ? [
          {
            message: {
              customType: RETRY_TYPE,
              display: true,
              content: `Retried after a transient provider error (attempt ${attempt})`,
            },
            options: { triggerTurn: true },
          },
        ]
      : [],
    "exact retry submission within the configured window",
  );
  assert.equal(pi.timerCount(), 0, "no timer after submission or expiry");
  if (launchAt === expiresAt) {
    hit?.("expiry-equality");
  }
  return launchAt;
}

function checkBusyExpiry(pi: Host, want: Due, hit: ScheduleHit): void {
  assert.equal(pi.widgetText(RETRY_TYPE), undefined, "no widget after expiry");
  assertScheduleNotice(pi.notifications.at(-1)?.message ?? "", { ...want, gaveUp: true });
  hit("gives-up-while-busy");
}

function assertSchedule(
  plan: Plan,
  mode: Mode,
  steps: ReadonlyArray<Step>,
  hit: ScheduleHit,
): void {
  const pi = setup(plan, mode);
  let now = 0;
  let streak: StreakModel | undefined;
  for (const { jump, event, error, tick } of steps) {
    resetEvents[event](pi);
    markReset(hit, streak, event);
    if (event !== "none" && event !== "extension") {
      streak = undefined;
    }
    now += jump * MINUTE;
    const want = expectedOutcome(plan, now, streak);
    assertScheduleNotice(failOnce(pi, now, error), want);
    assert.equal(pi.timerCount(), Number(!want.gaveUp), "timer armed only for a qualifying retry");
    markSchedule(hit, plan, want);
    if (want.gaveUp) {
      streak = undefined;
      continue;
    }
    if ((want.resetsAt - now) % MINUTE !== 0) {
      hit("fractional-before-due");
    }
    now = checkSubmission(pi, want, tick, hit);
    streak =
      now <= want.expiresAt ? { startedAt: want.startedAt, attempts: want.attempt } : undefined;
    if (tick.endsWith("past-expiry")) {
      checkBusyExpiry(pi, want, hit);
    }
  }
}

const fractional = integers({ minValue: 1, maxValue: 240 }).map((eighths) => eighths / 8);
const profiles = ["attempt-cap", "window-cap", "exact-window", "general"] as const;

function drawPlan(tc: TestCase, profile: (typeof profiles)[number]): Plan {
  const delay = tc.draw(fractional);
  const plans = {
    "attempt-cap": () => ({ delaysMinutes: [delay], maxAttempts: 2, windowMinutes: delay * 4 }),
    "window-cap": () => ({ delaysMinutes: [delay], maxAttempts: 5, windowMinutes: delay * 1.5 }),
    "exact-window": () => ({ delaysMinutes: [delay], maxAttempts: 5, windowMinutes: delay }),
    general: () => ({
      delaysMinutes: tc.draw(arrays(fractional, { minSize: 1, maxSize: 6 })),
      maxAttempts: tc.draw(integers({ minValue: 1, maxValue: 12 })),
      windowMinutes: tc.draw(integers({ minValue: 1, maxValue: 240 })),
    }),
  };
  return plans[profile]();
}

function drawSteps(tc: TestCase, profile: (typeof profiles)[number]): Array<Step> {
  const steps = tc.draw(
    arrays(
      record({
        jump: integers({ minValue: 0, maxValue: 20 }),
        event: sampledFrom(EVENTS),
        error: sampledFrom(TRANSIENT_MESSAGES),
        tick: sampledFrom(TICKS),
      }),
      { minSize: 1, maxSize: 15 },
    ),
  );
  const opening = { jump: 0, event: "none", error: TRANSIENT_MESSAGES[0], tick: "due" } as const;
  return profile === "general" ? steps : [opening, opening, opening, ...steps];
}

type SettingsLeaf = number | string | boolean | null | Array<number>;

type FieldName = keyof TransientSettings;

type TestFields = Partial<Record<FieldName, SettingsLeaf>>;

const fieldNames = ["enabled", "delaysMinutes", "maxAttempts", "windowMinutes"] as const;

const leaf = oneOf<SettingsLeaf>(
  integers({ minValue: -5, maxValue: 400 }),
  floats({ allowNan: true, allowInfinity: true }),
  floats({ minValue: 0.1, maxValue: 50 }),
  text({ maxSize: 5 }),
  booleans(),
  just(null),
  arrays(integers({ minValue: -3, maxValue: 40 }), { maxSize: 4 }),
  arrays(floats({ allowNan: true, allowInfinity: true }), { maxSize: 3 }),
);

const INVALID_SETTINGS_WARNING = "Invalid piRetry.transient settings; using the defaults.";

type SettingsRecord = {
  readonly piRetry?: unknown;
  readonly autoResume?: unknown;
};

function hasInvalidWarning(pi: Host): boolean {
  return pi.notifications.some(({ message }) => message === INVALID_SETTINGS_WARNING);
}

function probeWindowExpiry(input: RetrySettingsInput, checkpoints: ReadonlyArray<number>) {
  const pi = fakePi("tui", input);
  registerRetry(pi.pi, pi.deps);
  pi.startRun();
  if (settleError(pi) === undefined) {
    pi.shutdown();
    return [];
  }
  pi.setIdle(false);
  const alive: Array<boolean> = [];
  for (const at of checkpoints) {
    pi.advanceTo(at);
    alive.push(pi.timerCount() === 1);
  }
  pi.shutdown();
  return alive;
}

function assertScheduledForward(scheduledAt: number, now: number, first: boolean): void {
  assert.ok(Number.isFinite(scheduledAt) && scheduledAt >= now);
  if (first) {
    assert.ok(scheduledAt > 0);
  }
}

function windowCheckpoints(extraWindowMs: number | undefined): Array<number> {
  const checkpoints = [9 * MINUTE, 9 * MINUTE + 1, 120 * MINUTE, 120 * MINUTE + 1];
  if (extraWindowMs !== undefined && Number.isFinite(extraWindowMs) && extraWindowMs > 0) {
    checkpoints.push(extraWindowMs, extraWindowMs + 1);
  }
  return checkpoints.toSorted((left, right) => left - right);
}

function probeTransientSettings(input: RetrySettingsInput, extraWindowMs?: number) {
  let scheduledAt: number | undefined;
  const pi = fakePi("tui", input);
  registerRetry(pi.pi, {
    ...pi.deps,
    formatTime: (at) => {
      scheduledAt = at;
      return pi.deps.formatTime(at);
    },
  });
  let now = 0;
  const steps: Array<{ readonly omitted: boolean; readonly resetsAt: number | undefined }> = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    scheduledAt = undefined;
    pi.startRun();
    const result = settleError(pi);
    steps.push({ omitted: result !== undefined, resetsAt: scheduledAt });
    if (result === undefined || scheduledAt === undefined) {
      break;
    }
    assertScheduledForward(scheduledAt, now, attempt === 0);
    now = scheduledAt;
    pi.advanceTo(now);
  }
  pi.shutdown();
  const warned = hasInvalidWarning(pi);
  const checkpoints = windowCheckpoints(extraWindowMs);
  const windowAlive =
    !warned && steps[0]?.omitted === true ? probeWindowExpiry(input, checkpoints) : [];
  return { warned, steps, notifications: pi.notifications, windowAlive };
}

function assertObservedSettings(
  input: RetrySettingsInput,
  expected: TransientSettings | undefined,
): void {
  const pi = fakePi("tui", input);
  registerRetry(pi.pi, pi.deps);
  if (expected === undefined) {
    pi.startRun();
    assert.deepEqual(settleError(pi), omitted("a"));
    assert.equal(hasInvalidWarning(pi), true, "invalid settings must emit a warning");
    pi.shutdown();
    return;
  }
  if (!expected.enabled) {
    pi.startRun();
    assert.equal(settleError(pi), undefined);
    assert.deepEqual(pi.notifications, []);
    assert.equal(pi.timerCount(), 0);
    pi.shutdown();
    return;
  }
  let now = 0;
  let streak: StreakModel | undefined;
  for (let attempt = 1; attempt <= expected.maxAttempts + 1; attempt += 1) {
    const want = expectedOutcome(expected, now, streak);
    assertScheduleNotice(failOnce(pi, now, TRANSIENT_MESSAGES[0]), want);
    assert.equal(hasInvalidWarning(pi), false, "valid settings must not emit a warning");
    assert.equal(pi.timerCount(), Number(!want.gaveUp));
    if (want.gaveUp) {
      break;
    }
    now = checkSubmission(pi, want, "due");
    streak = { startedAt: want.startedAt, attempts: want.attempt };
  }
  pi.shutdown();
  const firstDelay = expected.delaysMinutes[0];
  assert.ok(firstDelay !== undefined);
  if (firstDelay <= expected.windowMinutes) {
    const expiresAt = expected.windowMinutes * MINUTE;
    assert.deepEqual(probeWindowExpiry(input, [expiresAt, expiresAt + 1]), [true, false]);
  }
}

function assertReader(settingsCase: number, fields: TestFields, junkKeys: Array<string>): void {
  const transient = fields;
  const plain = unpollutedSettings(settingsCase, transient, fields);

  const junk = Object.fromEntries(
    junkKeys.map((key) => [key, { maxAttempts: 99, enabled: false }]),
  );

  const inherited = { maxAttempts: 3, delaysMinutes: [7], windowMinutes: 9, enabled: false };
  const top = wrap(plain, { piRetry: { transient: inherited } });

  const polluted =
    settingsCase === 0
      ? wrap(
          {
            piRetry: wrap(
              { transient: wrap({ ...transient, ...junk }, inherited), ...junk },
              { transient: inherited },
            ),
            ...junk,
          },
          {},
        )
      : top;

  const extraWindowMs =
    typeof fields.windowMinutes === "number" ? fields.windowMinutes * MINUTE : undefined;
  const base = probeTransientSettings(plain, extraWindowMs);
  const result = probeTransientSettings(polluted, extraWindowMs);
  assert.deepEqual(result, base, "junk keys such as __proto__/constructor change nothing");
}

function drawFields(tc: TestCase): TestFields {
  const fields: TestFields = {};

  for (const name of fieldNames) {
    if (tc.draw(booleans())) {
      fields[name] = tc.draw(leaf);
    }
  }

  if (tc.draw(weightedBooleans(0.1), "empty delays")) {
    fields.delaysMinutes = [];
  }

  return fields;
}

function unpollutedSettings(
  settingsCase: number,
  transient: TestFields,
  fields: TestFields,
): SettingsRecord & TestFields {
  if (settingsCase === 0) {
    return { piRetry: { transient } };
  }

  return settingsCase === 1 ? { piRetry: fields.enabled } : { ...fields };
}

function wrap<Fields extends SettingsRecord | TestFields | { transient: TestFields }>(
  own: Fields,
  proto: SettingsRecord | TestFields | { transient: TestFields },
): Fields {
  const copy = { ...own };
  Object.setPrototypeOf(copy, proto);

  return copy;
}

const documentedDefaults: TransientSettings = {
  enabled: true,
  delaysMinutes: [1, 2, 5, 10, 15],
  maxAttempts: 8,
  windowMinutes: 120,
};

const readerLabels = [
  "legacy-only",
  "valid-current-vs-valid-legacy",
  "bad-current-vs-valid-legacy",
  "positive-fraction",
] as const;

function drawPartialSettings(tc: TestCase) {
  return tc.draw(
    record({
      enabled: oneOf(booleans(), just(null), just(undefined)),
      delaysMinutes: oneOf(
        arrays(fractional, { minSize: 1, maxSize: 4 }),
        just(null),
        just(undefined),
      ),
      maxAttempts: oneOf(integers({ minValue: 1, maxValue: 7 }), just(undefined)),
      windowMinutes: oneOf(fractional, just(null), just(undefined)),
    }),
  );
}

const invalidValues = {
  enabled: "false",
  delaysMinutes: [1, 0],
  maxAttempts: 0.5,
  windowMinutes: -1,
};

function checkSettingsPrecedence(tc: TestCase, hit: Hit<(typeof readerLabels)[number]>): void {
  const current = drawPartialSettings(tc);
  const legacy = drawPartialSettings(tc);
  const field = tc.draw(sampledFrom(fieldNames));
  const autoResume = { transient: { ...legacy, maxAttempts: 15 } };
  const legacyExpected = { ...mergeSettings(legacy), maxAttempts: 15 };
  tc.note(JSON.stringify({ current, autoResume, invalidField: field }));
  const absent = tc.draw(sampledFrom([{}, { piRetry: undefined }, { piRetry: null }]));
  assertObservedSettings({ ...absent, autoResume }, legacyExpected);
  hit("legacy-only");
  assertObservedSettings({ piRetry: { transient: current }, autoResume }, mergeSettings(current));
  assertObservedSettings({ piRetry: {}, autoResume }, documentedDefaults);
  hit("valid-current-vs-valid-legacy");
  assertObservedSettings(
    {
      piRetry: { transient: { ...current, [field]: invalidValues[field] } },
      autoResume,
    },
    undefined,
  );
  hit("bad-current-vs-valid-legacy");
  if (current.delaysMinutes?.some((delay) => !Number.isInteger(delay)) === true) {
    hit("positive-fraction");
  }
}

function mergeSettings(partial: ReturnType<typeof drawPartialSettings>): TransientSettings {
  return {
    ...documentedDefaults,
    ...Object.fromEntries(
      Object.entries(partial).filter(([, value]) => value !== null && value !== undefined),
    ),
  };
}

const classifications = [
  { label: "unavailable", error: "503 Service Unavailable", retry: true },
  { label: "oauth-transport", error: "OAuth refresh failed for openai: fetch failed", retry: true },
  { label: "quota-with-throttle", error: '429 {"code":"insufficient_quota"}', retry: false },
  { label: "overflow-with-transport", error: "prompt is too long: fetch failed", retry: false },
  { label: "auth-rejection", error: "401 Unauthorized: invalid x-api-key", retry: false },
  {
    label: "invalid-request",
    error: "400 invalid_request_error: messages: field required",
    retry: false,
  },
  { label: "budget", error: "Claude reached its budget limit and stopped.", retry: false },
  { label: "cancellation", error: "Request was cancelled by the user.", retry: false },
  {
    label: "overflow",
    error: "prompt is too long: 213000 tokens > 200000 maximum",
    retry: false,
  },
  { label: "overflow-terminated", error: "context_length_exceeded: terminated", retry: false },
  { label: "unrecognised", error: "Something unexpected happened", retry: false },
  { label: "oversized-413", error: "413 Connection error.", retry: false },
  { label: "sdk-exact", error: TRANSIENT_MESSAGES[5], retry: true },
  { label: "sdk-exact", error: TRANSIENT_MESSAGES[6], retry: true },
  { label: "sdk-near-miss", error: TRANSIENT_MESSAGES[5], retry: false },
  { label: "sdk-near-miss", error: TRANSIENT_MESSAGES[6], retry: false },
] as const;

function checkClassification(
  tc: TestCase,
  hit: Hit<(typeof classifications)[number]["label"]>,
): void {
  const { label, error, retry } = tc.draw(sampledFrom(classifications));
  const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
  const provider = tc.draw(sampledFrom(["claude", "claude-sdk", "openai", "cerebras"]));
  const suffix = tc.draw(sampledFrom([" (request id abc)", " [request xyz]", ": no details"]));
  const prefix = tc.draw(sampledFrom(["", "Provider response: ", "Upstream: "]));
  const verbatimForms: Partial<Record<typeof label, string>> = {
    "sdk-exact": error,
    "oversized-413": error,
    "sdk-near-miss": `${error}${suffix}`,
  };
  const errorText = verbatimForms[label] ?? `${prefix}${error}${suffix}`;
  const prior = tc.draw(booleans()) ? [assistantEntry("old", "error", "Connection error.")] : [];
  tc.note(JSON.stringify({ label, mode, provider, errorText }));
  const failed = assistantEntry("a", "error", errorText, provider);
  if (label === "oversized-413") {
    const message = failed.messages[0];
    assert(message?.role === "assistant");
    assert.equal(
      isRetryableAssistantError(message),
      true,
      "Pi's own pattern calls an oversized prompt retryable; this extension must not",
    );
  }
  const pi = fakePi(mode);
  registerRetry(pi.pi, pi.deps);
  pi.startRun();
  assert.deepEqual(
    pi.settle("error", [...prior, userEntry("u"), failed]),
    retry ? omitted("a") : undefined,
  );
  assert.equal(pi.timerCount(), Number(retry));
  assert.equal(pi.notifications.length, Number(retry));
  pi.shutdown();
  hit(label);
}

const substitutionLabels = [
  "invalid-after-valid",
  "second-invalid-no-warning",
  "disabled-transient-valid-usage",
  "current-section",
  "legacy-section",
] as const;

type SettingsSection = "piRetry" | "autoResume";

function settingsFailure(
  pi: Host,
  transient: unknown,
  delay: number,
  attempt: number,
  section: SettingsSection,
): void {
  pi.setSettings({ [section]: { transient } });
  pi.input("extension");
  pi.startRun();
  assert.deepEqual(settleError(pi), omitted("a"));
  const due = pi.deps.now() + delay * MINUTE;
  checkSubmission(pi, { resetsAt: due, expiresAt: due, attempt }, "due");
}

function checkSettingsWarnings(pi: Host): void {
  assert.deepEqual(
    pi.notifications.filter(({ message }) => message.startsWith("Invalid piRetry")),
    [
      {
        message: "Invalid piRetry.transient settings; using the defaults.",
        level: "warning",
      },
    ],
  );
}

function withUsageNotice(pi: Host, delay: number) {
  pi.startRun();
  pi.publish(USAGE_LIMIT_CHANNEL, { resetsAt: pi.deps.now() + delay });
  return settleError(pi);
}

async function checkSubstitution(
  tc: TestCase,
  hit: Hit<(typeof substitutionLabels)[number]>,
): Promise<void> {
  const delay = tc.draw(fractional) + 3;
  const badFields = tc.draw(arrays(sampledFrom(fieldNames), { minSize: 2, maxSize: 2 }));
  const section = tc.draw(sampledFrom(["piRetry", "autoResume"] as const));
  const pi = setup({ delaysMinutes: [delay], windowMinutes: 120, maxAttempts: 12 }, "rpc");
  tc.note(JSON.stringify({ delay, badFields, section }));
  hit(section === "piRetry" ? "current-section" : "legacy-section");
  settingsFailure(pi, { delaysMinutes: [delay] }, delay, 1, section);
  for (const [index, field] of badFields.entries()) {
    const invalid = {
      delaysMinutes: [delay],
      maxAttempts: 1,
      windowMinutes: 0.125,
      enabled: false,
      [field]: invalidValues[field],
    };
    settingsFailure(pi, invalid, index === 0 ? 2 : 5, index + 2, section);
    checkSettingsWarnings(pi);
    hit(index === 0 ? "invalid-after-valid" : "second-invalid-no-warning");
  }
  settingsFailure(pi, { delaysMinutes: [delay + 1] }, delay + 1, 4, section);
  pi.setSettings({ [section]: { transient: { enabled: false } } });
  pi.startRun();
  assert.equal(settleError(pi), undefined);
  assert.equal(pi.timerCount(), 0);
  assert.deepEqual(withUsageNotice(pi, delay * MINUTE), omitted("a"));
  hit("disabled-transient-valid-usage");
  assert.equal(pi.timerCount(), 1);
  await pi.command("off");
  assert.equal(withUsageNotice(pi, delay * MINUTE), undefined);
  assert.equal(pi.timerCount(), 0);
}

function checkScheduleTrace(tc: TestCase, hit: ScheduleHit): void {
  const profile = tc.draw(sampledFrom(profiles));
  const plan = drawPlan(tc, profile);
  const mode = tc.draw(sampledFrom(MODES));
  const steps = drawSteps(tc, profile);
  tc.note(JSON.stringify({ mode, plan, steps }));
  if (SCHEDULING_MODES.has(mode)) {
    assertSchedule(plan, mode, steps, hit);
  } else {
    assertNeverSchedules(plan, mode, steps);
  }
  hit(mode);
}

const maxDateMs = 8.64e15;
const retryMinutes = oneOf(
  floats({ minValue: Number.MIN_VALUE, maxValue: 300 }),
  floats({ minValue: Number.MIN_VALUE, maxValue: Number.MAX_VALUE }),
  sampledFrom([300, 300.00000000000006, 1e12, Number.MAX_VALUE]),
);
const formatLabels = ["notice-formatted", "date-overflow"] as const;
const retryClockTime = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

function checkAcceptedSettingsFormat(tc: TestCase, hit: Hit<(typeof formatLabels)[number]>): void {
  const delay = tc.draw(retryMinutes);
  const transient = tc.draw(
    record({
      enabled: booleans(),
      delaysMinutes: arrays(retryMinutes, { maxSize: 3 }).map((tail) => [delay, ...tail]),
      maxAttempts: oneOf(integers({ minValue: 1, maxValue: 64 }), just(Number.MAX_VALUE)),
      windowMinutes: oneOf(just(delay), retryMinutes),
    }),
  );
  const input = { piRetry: { transient } };
  tc.note(JSON.stringify(transient));

  const now = tc.draw(
    oneOf(integers({ minValue: -maxDateMs, maxValue: maxDateMs }), just(maxDateMs)),
  );
  const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
  const pi = fakePi(mode, input);
  registerRetry(pi.pi, { ...pi.deps, formatTime: (at) => retryClockTime.format(at) });
  pi.advanceTo(now);
  pi.startRun();
  const result = settleError(pi);
  assert.equal(hasInvalidWarning(pi), false, "valid settings must be accepted without warning");
  if (!transient.enabled) {
    assert.equal(result, undefined);
    assert.equal(pi.timerCount(), 0);
  }
  if (result !== undefined) {
    assert.match(pi.notifications.at(-1)?.message ?? "", /Pi will retry at .+/u);
    assert.match(pi.widgetText(RETRY_TYPE) ?? "", /retry at .+/u);
    hit("notice-formatted");
  }
  const resetsAt = now + delay * MINUTE;
  const expiresAt = now + transient.windowMinutes * MINUTE;
  if (transient.enabled && resetsAt <= expiresAt && resetsAt > maxDateMs) {
    assertGaveUpOnDateOverflow(pi, result);
    hit("date-overflow");
  }
  pi.shutdown();
}

function assertGaveUpOnDateOverflow(pi: Host, result: unknown): void {
  assert.equal(result, undefined);
  assert.equal(pi.timerCount(), 0);
  assert.equal(
    pi.notifications.at(-1)?.message,
    "Provider error persists after 0 automatic retries. Send a message to continue.",
  );
}

const onTimeLabels = [
  "fractional-due",
  "due-at-window-end",
  "later-attempt",
  "sub-minute-checks",
] as const;
type OnTimeHit = Hit<(typeof onTimeLabels)[number]>;

function drawOnTimePlan(tc: TestCase): Plan {
  const first = tc.draw(fractional);
  const delaysMinutes = [first, ...tc.draw(arrays(fractional, { maxSize: 3 }))];
  return {
    delaysMinutes,
    maxAttempts: tc.draw(integers({ minValue: 1, maxValue: 6 })),
    windowMinutes: tc.draw(oneOf(just(first), integers({ minValue: 1, maxValue: 240 }))),
  };
}

function markOnTime(hit: OnTimeHit, want: Due, step: number): void {
  if (want.resetsAt % MINUTE !== 0) {
    hit("fractional-due");
  }
  if (want.resetsAt === want.expiresAt) {
    hit("due-at-window-end");
  }
  if (want.attempt > 1) {
    hit("later-attempt");
  }
  if (step < MINUTE) {
    hit("sub-minute-checks");
  }
}

function checkUntilSent(pi: Host, from: number, step: number, due: number): number {
  const before = pi.sent.length;
  let at = from;
  while (at < due && pi.sent.length === before) {
    at += step;
    pi.advanceTo(at);
  }
  return at;
}

function checkOnTime(tc: TestCase, hit: OnTimeHit): void {
  const plan = drawOnTimePlan(tc);
  const step = tc.draw(integers({ minValue: MINUTE / 8, maxValue: MINUTE }));
  const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
  tc.note(JSON.stringify({ plan, step, mode }));
  const pi = setup(plan, mode);
  let now = 0;
  let streak: StreakModel | undefined;
  for (let want = expectedOutcome(plan, now); !want.gaveUp;) {
    assertScheduleNotice(failOnce(pi, now, TRANSIENT_MESSAGES[0]), want);
    markOnTime(hit, want, step);
    now = checkUntilSent(pi, now, step, want.resetsAt);
    assert.deepEqual(pi.sentTimes.slice(want.attempt - 1), [want.resetsAt], "on time");
    assert.equal(pi.timerCount(), 0, "no timer after submission");
    streak = { startedAt: want.startedAt, attempts: want.attempt };
    want = expectedOutcome(plan, now, streak);
  }
  pi.shutdown();
}

function assertGaveUpWithoutSending(pi: Host, plan: Plan): void {
  assert.deepEqual(pi.sent, []);
  assert.equal(pi.timerCount(), 0);
  assert.equal(pi.widgetText(RETRY_TYPE), undefined);
  assertScheduleNotice(pi.notifications.at(-1)?.message ?? "", {
    ...expectedOutcome(plan, 0),
    gaveUp: true,
  });
}

describe("transient backoff properties", () => {
  test("RT04 a long transient wait expires at its first check after wall time jumps past the window", () => {
    assertHegel(settings, (tc) => {
      const delay = tc.draw(integers({ minValue: 2, maxValue: 120 }));
      const window = delay + tc.draw(integers({ minValue: 0, maxValue: 120 }));
      const jumpAt = tc.draw(integers({ minValue: 0, maxValue: MINUTE - 1 }));
      const overrun = tc.draw(integers({ minValue: 1, maxValue: MINUTE }));
      const mode = tc.draw(sampledFrom(["tui", "rpc"] as const));
      const plan = { delaysMinutes: [delay], windowMinutes: window, maxAttempts: 8 };
      const pi = setup(plan, mode);
      assertScheduleNotice(failOnce(pi, 0, TRANSIENT_MESSAGES[0]), expectedOutcome(plan, 0));
      pi.advanceTo(jumpAt, "scheduled");
      pi.jumpWallBy((window - 1) * MINUTE + overrun);
      pi.advanceTo(MINUTE - 1, "scheduled");
      assert.equal(pi.timerCount(), 1);
      pi.advanceTo(MINUTE, "scheduled");
      assertGaveUpWithoutSending(pi, plan);
    });
  });

  test("schedule matches the independent model in every mode", async () => {
    await reachRun(settings, scheduleLabels, checkScheduleTrace);
  });

  test("RT04 does not submit at the first idle check after the window when Pi was busy at the due time", () => {
    assertSchedule(
      { delaysMinutes: [0.125], maxAttempts: 2, windowMinutes: 0.5 },
      "tui",
      [
        {
          jump: 0,
          event: "none",
          error: TRANSIENT_MESSAGES[0],
          tick: "busy-then-idle-past-expiry",
        },
      ],
      () => undefined,
    );
  });

  test("submits an idle retry announced inside the window at the announced time", async () => {
    await reachRun(settings, onTimeLabels, checkOnTime);
  });

  test("accepted settings never throw when scheduling and formatting a retry", async () => {
    await reachRun(settings, formatLabels, checkAcceptedSettingsFormat);
  });

  test("RT01 classifies labeled terminal provider failures", async () => {
    await reachRun(
      propertySettings(200),
      classifications.map(({ label }) => label),
      checkClassification,
    );
  });

  test("RT14 substitutes whole defaults and rereads settings without disabling usage retries", async () => {
    await reachRun(propertySettings(65), substitutionLabels, checkSubstitution);
  });

  test("reader never throws, only returns valid settings, ignores prototype keys", async () => {
    await reachRun(settings, readerLabels, (tc, hit) => {
      const fields = drawFields(tc);
      const settingsCase = tc.draw(integers({ minValue: 0, maxValue: 2 }));

      const junk = tc.draw(
        arrays(sampledFrom(["__proto__", "constructor", "prototype", "toString"]), {
          maxSize: 4,
        }),
      );

      assertReader(settingsCase, fields, junk);
      checkSettingsPrecedence(tc, hit);
    });
  });
});
