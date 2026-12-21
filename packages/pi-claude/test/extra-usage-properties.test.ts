import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Effect } from "effect";
import { afterEach, assert, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { ceilMinute, formatLocalTime } from "../../shared/usage-limit";
import type { BridgeEvent } from "../bridge";
import registerClaudeProvider from "../index";
import type { ClaudeRegistration } from "../index";
import { SdkOverageError } from "../sdk/errors";
import { createPlanLimitedRunner } from "../sdk/plan-limits";
import type { RunSdkQuery } from "../sdk/runner";
import {
  deliverToolUse,
  installedHook,
  requestFixture,
  resultMessage,
  sonnet,
  textDelta,
  transcriptFixture,
} from "./fixtures";

type Command = Parameters<ClaudeRegistration["registerCommand"]>[1];

function commandFor(allowed: boolean) {
  vi.stubEnv("PI_CLAUDE_PATH", "/offline/missing-test-claude");
  vi.stubEnv("PI_CLAUDE_ALLOW_EXTRA_USAGE", allowed ? "1" : "0");
  vi.stubEnv("PI_CLAUDE_CACHE_DIAGNOSTICS", "0");
  vi.stubEnv("PI_CLAUDE_CACHE_DIAGNOSTICS_FILE", "");
  let command: Command | undefined;
  registerClaudeProvider({
    registerCommand: (name, options) => {
      if (name === "claude") {
        command = options;
      }
    },
    registerProvider: () => undefined,
    registerTool: () => undefined,
    on: () => undefined,
    events: { emit: () => undefined },
  });
  assert(command !== undefined);
  return command;
}

async function invoke(command: Command, args: string, hasUI = true) {
  const notices: Array<{ text: string; level: string | undefined }> = [];
  await command.handler(args, {
    hasUI,
    ui: {
      notify: (text, level) => {
        notices.push({ text, level });
      },
    },
  });
  return notices;
}

const actions = ["status", "usage", "extra-usage", "extra-usage on", "extra-usage off"] as const;
const grammarCases = ["known", "padded", "malformed", "headless"] as const;

function drawCommand(tc: TestCase) {
  const kind = tc.draw(sampledFrom(grammarCases), "grammar case");
  const action = tc.draw(
    sampledFrom(["extra-usage", "extra-usage on", "extra-usage off"] as const),
    "action",
  );
  const suffix = tc.draw(sampledFrom(["?", "ON", "extra", "on off"]), "invalid suffix");
  const gap = tc.draw(sampledFrom(["\t", " \n ", "\u2003"]), "whitespace");
  const prefixOf = tc.draw(sampledFrom(actions), "completion target");
  const index = tc.draw(integers({ minValue: 0, maxValue: prefixOf.length }), "prefix end");
  const query = tc.draw(
    sampledFrom(["", "status", "usage", "extra-usage on", "extra-usage off"] as const),
    "headless action",
  );
  const raw = {
    known: action,
    padded: `${gap}${action.replaceAll(" ", gap)}${gap}`,
    malformed: `${action}${gap}${suffix}`,
    headless: query,
  }[kind];
  return {
    kind,
    action,
    raw,
    prefix: prefixOf.slice(0, index),
    initial:
      query === "extra-usage off" ||
      (query !== "extra-usage on" && tc.draw(booleans(), "initial switch")),
  };
}

function assertSwitch(notices: Awaited<ReturnType<typeof invoke>>, allowed: boolean) {
  expect(notices).toHaveLength(1);
  expect(notices[0]?.text).toContain(allowed ? "Extra Usage allowed" : "Extra Usage blocked");
  expect(notices[0]?.level).toBe(allowed ? "warning" : "info");
}

function assertNotices(
  kind: (typeof grammarCases)[number],
  notices: Awaited<ReturnType<typeof invoke>>,
  allowed: boolean,
) {
  const invalid = [
    { text: "Usage: /claude [status|usage|extra-usage [on|off]]", level: "warning" },
  ];
  const checks = {
    known: () => {
      assertSwitch(notices, allowed);
    },
    padded: () => {
      assertSwitch(notices, allowed);
    },
    malformed: () => {
      expect(notices).toStrictEqual(invalid);
    },
    headless: () => {
      expect(notices).toStrictEqual([]);
    },
  };
  checks[kind]();
}

async function assertCommand(input: ReturnType<typeof drawCommand>) {
  const command = commandFor(input.initial);
  const changes = {
    "extra-usage": input.initial,
    "extra-usage on": true,
    "extra-usage off": false,
  };
  const allowed =
    input.kind === "known" || input.kind === "padded" ? changes[input.action] : input.initial;
  assertNotices(input.kind, await invoke(command, input.raw, input.kind !== "headless"), allowed);
  assertSwitch(await invoke(command, "extra-usage"), allowed);
  expect(command.getArgumentCompletions?.(input.prefix)).toStrictEqual(
    actions.flatMap((value) => (value.startsWith(input.prefix) ? [{ value, label: value }] : [])),
  );
}

const reset = 1_800_000_000;
const limitEncodings = ["flag", "bucket", "rejected bucket", "plan"] as const;
type Encoding = (typeof limitEncodings)[number];

function limit(encoding: Encoding) {
  const fields = {
    flag: { status: "allowed", isUsingOverage: true, overageResetsAt: reset },
    bucket: { status: "allowed", rateLimitType: "overage", overageResetsAt: reset },
    "rejected bucket": { status: "rejected", rateLimitType: "overage", resetsAt: reset },
    plan: { status: "allowed", isUsingOverage: false, resetsAt: reset },
  };
  return { type: "rate_limit_event", rate_limit_info: fields[encoding] };
}

const transition = ["enable", "disable", "allow then block", "not overage"] as const;
const toggles = ["on", "off", "status"] as const;

type Step = { readonly toggle: (typeof toggles)[number]; readonly encoding: Encoding };

function drawBilling(tc: TestCase) {
  const branch = tc.draw(sampledFrom(transition), "in-flight switch transition");
  const paid = tc.draw(sampledFrom(["flag", "bucket"] as const), "overage encoding");
  const free = tc.draw(sampledFrom(["plan", "rejected bucket"] as const), "ordinary rate event");
  const lead = tc.draw(arrays(sampledFrom(limitEncodings), { maxSize: 5 }), "other events");
  const rows = {
    enable: [{ toggle: "on", encoding: paid }],
    disable: [{ toggle: "off", encoding: paid }],
    "allow then block": [
      { toggle: "on", encoding: paid },
      { toggle: "off", encoding: paid },
    ],
    "not overage": [{ toggle: "off", encoding: free }],
  } satisfies Record<typeof branch, ReadonlyArray<Step>>;
  const steps: ReadonlyArray<Step> = [
    ...lead.map((encoding, index): Step => ({ toggle: index === 0 ? "on" : "status", encoding })),
    ...rows[branch],
  ];
  return { branch, initial: branch === "disable", steps };
}

function switchTo(toggle: Step["toggle"], previous: boolean) {
  return { on: true, off: false, status: previous }[toggle];
}

async function playBilling(initial: boolean, steps: ReadonlyArray<Step>) {
  let allowed = initial;
  let reads = 0;
  let closed = 0;
  let signal: AbortSignal | undefined;
  const noticed: Array<unknown> = [];
  const seen: Array<unknown> = [];
  const planReset = (reset - 3600) * 1000;
  const frames = steps.map(({ encoding }) => limit(encoding));
  async function* query(params: Parameters<RunSdkQuery>[0]) {
    signal = params.options?.abortController?.signal;
    signal?.addEventListener("abort", () => noticed.push("abort"), { once: true });
    try {
      await deliverToolUse(installedHook(params), { id: "deferred", input: { path: "/offline" } });
      yield textDelta("prefix");
      for (const [index, step] of steps.entries()) {
        allowed = switchTo(step.toggle, allowed);
        yield frames[index];
        yield textDelta(`:${index}`);
      }
      yield resultMessage({ terminal_reason: "tool_deferred" });
    } finally {
      closed++;
    }
  }
  const run = createPlanLimitedRunner({
    runSdkQuery: query,
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    allowExtraUsage: () => {
      reads++;
      return allowed;
    },
    usageLookup: () =>
      Effect.sync(() => {
        noticed.push("lookup");
        return planReset;
      }),
    usageLimitObserver: (notice) => {
      noticed.push(notice);
    },
  });
  const events: Array<BridgeEvent> = [];
  const stream = run(requestFixture(), sonnet, {
    onProviderStreamEvent: (raw) => {
      seen.push(raw);
    },
  });
  for await (const event of stream) {
    events.push(event);
    if (event.type === "failed") {
      noticed.push(event.error._tag);
    }
  }
  expect(closed).toBe(1);
  expect(signal?.aborted).toBe(true);
  return {
    events,
    noticed,
    planReset,
    reads,
    seen: seen.filter((item) => frames.some((frame) => frame === item)),
    frames,
  };
}

function billingOracle(initial: boolean, steps: ReadonlyArray<Step>) {
  let allowed = initial;
  let reads = 0;
  for (const [index, step] of steps.entries()) {
    allowed = { on: true, off: false, status: allowed }[step.toggle];
    if (step.encoding === "flag" || step.encoding === "bucket") {
      reads++;
      if (!allowed) {
        return { accepted: index, reads, blocked: true };
      }
    }
  }
  return { accepted: steps.length, reads, blocked: false };
}

async function assertBilling({ initial, steps }: ReturnType<typeof drawBilling>) {
  const model = billingOracle(initial, steps);
  const { events, seen, frames, reads, planReset } = await playBilling(initial, steps);
  expect(reads).toBe(model.reads);
  expect(seen).toStrictEqual(frames.slice(0, model.accepted + Number(model.blocked)));
  const text = events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []));
  expect(text).toStrictEqual([
    "prefix",
    ...steps.slice(0, model.accepted).map((_, index) => `:${index}`),
  ]);
  assertBillingTerminal(events, model.blocked, planReset);
}

function assertBillingTerminal(
  events: ReadonlyArray<BridgeEvent>,
  blocked: boolean,
  planReset: number,
) {
  const terminals = events.filter(
    (event) => event.type === "failed" || event.type === "tool_calls",
  );
  expect(terminals).toHaveLength(1);
  const terminal = terminals[0];
  expect(terminal?.type).toBe(blocked ? "failed" : "tool_calls");
  const error = terminal?.type === "failed" ? terminal.error : undefined;
  expect(overageReset(error)).toStrictEqual(blocked ? ["SdkOverageError", planReset] : undefined);
}

function overageReset(error: Extract<BridgeEvent, { type: "failed" }>["error"] | undefined) {
  if (error === undefined) {
    return undefined;
  }
  return [error._tag, error._tag === "SdkOverageError" ? error.resetsAt : undefined];
}

describe("Claude command and Extra Usage properties", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test(
    "honors the slash grammar, completion and headless switch isolation",
    { timeout: propertyTimeout(5000, 60) },
    async () => {
      await reachRun(propertySettings(60), grammarCases, async (tc, hit) => {
        const input = drawCommand(tc);
        await assertCommand(input);
        hit(input.kind);
      });
    },
  );

  test(
    "reads the Extra Usage switch at every billed frame",
    { timeout: propertyTimeout(5000, 110) },
    async () => {
      await reachRun(propertySettings(110), [...transition, ...limitEncodings], async (tc, hit) => {
        const input = drawBilling(tc);
        await assertBilling(input);
        hit(input.branch);
        for (const { encoding } of input.steps) {
          hit(encoding);
        }
      });
    },
  );

  test("aborts before lookup and publishes exactly one plan reset before failing", async () => {
    const { noticed, planReset } = await playBilling(false, [
      { toggle: "status", encoding: "flag" },
    ]);
    expect(noticed).toStrictEqual(["abort", "lookup", { resetsAt: planReset }, "SdkOverageError"]);
  });

  test("the guard error shows the continuation hint without triggering Pi's retry classifier", async () => {
    await new Hegel((tc) => {
      const epoch = tc.draw(integers({ minValue: 1_700_000_000_000, maxValue: 2_000_000_000_000 }));
      const zone = tc.draw(
        sampledFrom(["Etc/UTC", "Australia/Melbourne", "America/New_York", "Asia/Kathmandu"]),
      );
      vi.stubEnv("TZ", zone);
      for (const [resetsAt, suffix] of [
        [epoch, `; resets ${formatLocalTime(ceilMinute(epoch))}`],
        [undefined, ""],
      ] as const) {
        const { message } = new SdkOverageError({ resetsAt });
        const [assistant] = transcriptFixture([
          { role: "assistant", content: [], stopReason: "error", errorMessage: message },
        ]).messages;
        assert(assistant?.role === "assistant");
        expect(isRetryableAssistantError(assistant)).toBe(false);
        expect(message).not.toMatch(/rate limit|429|timeout|temporarily/iu);
        expect(message).toMatch(/^Plan limit reached[.;]/u);
        expect(message).toContain("/claude extra-usage on and send a message to continue now");
        expect(message.split(". Stopped")[0]).toBe(`Plan limit reached${suffix}`);
      }
    })
      .settings(propertySettings(60))
      .run();
  });
});
