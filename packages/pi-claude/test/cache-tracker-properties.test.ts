import assert from "node:assert/strict";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, just, oneOf, sampledFrom } from "@hegeldev/hegel/generators";
import { Clock, Effect } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings";
import type { PromptBlock } from "../agent-request";
import type { TokenUsage } from "../bridge";
import { createCacheDiagnosticTracker } from "../cache-tracker";
import type {
  CacheDiagnostic,
  CacheDiagnosticTracker,
  CacheRequestDiagnostic,
  CacheUsageDiagnostic,
} from "../cache-tracker";
import { queryDiagnostics } from "../sdk/query-diagnostics";

const settings = propertySettings(200);
const MODELS = ["claude/sonnet", "claude/claude-haiku-4-5", "other"] as const;

const MINIMUMS = new Map(
  Object.entries({
    "claude/sonnet": 512,
    "claude/claude-haiku-4-5": 4096,
    other: undefined,
  }),
);

const TTL_MS = { none: 0, "5m": 300_000, "1h": 3_600_000 } as const;

type Ttl = keyof typeof TTL_MS;

type Req = {
  readonly model: string;
  readonly reasoning: string | undefined;
  readonly tools: string | undefined;
  readonly ttl: Ttl | undefined;
  readonly blocks: ReadonlyArray<PromptBlock>;
};

type Pending = {
  readonly turn: number;
  readonly model: string;
  readonly ttl: Ttl;
  readonly previousTtl: Ttl | undefined;
  readonly change: CacheRequestDiagnostic["prefixChange"];
  readonly gap: number | undefined;
};

type Machine = {
  readonly tracker: CacheDiagnosticTracker;
  readonly clock: ManualClock;
  readonly events: Array<CacheDiagnostic>;
  previous: Req | undefined;
  previousAt: number;
  turn: number;
  now: number;
  readonly pending: Array<Pending>;
};

type ManualClock = { time: number };

function manualClockService(state: ManualClock): Clock.Clock {
  const nanos = () => BigInt(state.time) * 1_000_000n;

  return {
    currentTimeMillisUnsafe: () => state.time,
    currentTimeMillis: Effect.sync(() => state.time),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: () => Effect.void,
  };
}

function createMachine(): Machine {
  const events: Array<CacheDiagnostic> = [];
  const clock: ManualClock = { time: 0 };

  const tracker = Effect.runSync(
    createCacheDiagnosticTracker((event) => {
      events.push(event);
      throw new Error("sink failure");
    }).pipe(Effect.provideService(Clock.Clock, manualClockService(clock))),
  );

  return {
    tracker,
    clock,
    events,
    previous: undefined,
    previousAt: 0,
    turn: 0,
    now: 0,
    pending: [],
  };
}

function previousOf(machine: Machine): Req {
  assert.ok(machine.previous);

  return machine.previous;
}

function lastRequest(machine: Machine): CacheRequestDiagnostic {
  const event = machine.events.at(-1);
  assert.ok(event?.type === "request");

  return event;
}

function drawBlock(tc: TestCase): PromptBlock {
  const text = tc.draw(arrays(sampledFrom(["a", "b"]), { maxSize: 2 })).join("");
  const images = tc.draw(arrays(sampledFrom(["x", "yy"]), { maxSize: 1 }));

  return { text, images: images.map((data) => ({ data, mediaType: "image/png" })) };
}

function drawBlocks(tc: TestCase): Array<PromptBlock> {
  return tc.draw(integers({ minValue: 0, maxValue: 4 })) === 0
    ? []
    : Array.from({ length: tc.draw(integers({ minValue: 1, maxValue: 4 })) }, () => drawBlock(tc));
}

function drawSettings(tc: TestCase): Omit<Req, "blocks"> {
  return {
    model: tc.draw(sampledFrom(MODELS)),
    reasoning: tc.draw(sampledFrom([undefined, "low", "high"])),
    tools: tc.draw(sampledFrom([undefined, "t1", "t2"])),
    ttl: tc.draw(sampledFrom([undefined, "none", "5m", "1h"] as const)),
  };
}

function sameBlock(left: PromptBlock | undefined, right: PromptBlock | undefined): boolean {
  return (
    left !== undefined &&
    right !== undefined &&
    left.text === right.text &&
    left.images.length === right.images.length &&
    left.images.every((image, index) => image.data === right.images[index]?.data)
  );
}

function commonPrefix(previous: Req | undefined, blocks: ReadonlyArray<PromptBlock>): number {
  let count = 0;

  while (count < blocks.length && sameBlock(blocks[count], previous?.blocks[count])) {
    count += 1;
  }

  return count;
}

function characters(blocks: ReadonlyArray<PromptBlock>, images: boolean): number {
  return blocks.reduce(
    (total, block) =>
      total +
      (images
        ? block.images.reduce((sum, image) => sum + image.data.length, 0)
        : block.text.length),
    0,
  );
}

function expectedChange(
  previous: Req | undefined,
  req: Req,
  common: number,
): CacheRequestDiagnostic["prefixChange"] {
  if (previous === undefined) {
    return "first";
  }

  if (previous.model !== req.model) {
    return "model-changed";
  }

  if (previous.reasoning !== req.reasoning) {
    return "reasoning-changed";
  }

  if (previous.tools !== req.tools) {
    return "tools-changed";
  }

  if (common === req.blocks.length) {
    return "appended";
  }

  if (common === 0) {
    return "system-changed";
  }

  return common >= previous.blocks.length - 1 ? "appended" : "history-rewritten";
}

type CacheSettings = { ttl?: Ttl; reasoning?: string | undefined };

function submit(machine: Machine, req: Req): void {
  const before = machine.events.length;

  const requestInput: Pick<
    Parameters<CacheDiagnosticTracker>[1],
    "promptBlocks" | "cacheBreakpoints"
  > & {
    toolDescription?: string;
  } = { promptBlocks: req.blocks, cacheBreakpoints: [] };

  if (req.tools !== undefined) {
    requestInput.toolDescription = req.tools;
  }

  const cacheSettings: CacheSettings = {};

  if (req.ttl !== undefined) {
    cacheSettings.ttl = req.ttl;
  }

  cacheSettings.reasoning = req.reasoning;
  const recorder = machine.tracker(req.model, requestInput, cacheSettings);
  assert.equal(machine.events.length, before + 1);
  const event = machine.events.at(-1);
  assert.equal(event?.type, "request");
  assert.equal(event.type === "request" && event.turn, machine.turn + 1);
  machine.turn += 1;
  const request = event;
  const common = commonPrefix(machine.previous, req.blocks);
  const change = expectedChange(machine.previous, req, common);
  assert.equal(request.model, req.model);
  assert.equal(request.blocks, req.blocks.length);
  assert.ok(
    request.commonPrefixBlocks <= Math.min(req.blocks.length, machine.previous?.blocks.length ?? 0),
  );
  assert.equal(request.commonPrefixBlocks, common);
  assert.equal(request.textCharacters, characters(req.blocks, false));
  assert.equal(request.imageBase64Characters, characters(req.blocks, true));
  assert.equal(
    request.commonPrefixCharacters,
    characters(req.blocks.slice(0, common), false) + characters(req.blocks.slice(0, common), true),
  );
  assert.equal(request.prefixChange, change);
  assert.equal(request.minimumCacheableTokens, MINIMUMS.get(req.model));
  const gap = machine.previous === undefined ? undefined : machine.now - machine.previousAt;
  assert.equal(request.msSincePreviousRequest, gap);
  machine.pending.push({
    turn: machine.turn,
    model: req.model,
    ttl: req.ttl ?? "5m",
    previousTtl: machine.previous?.ttl,
    change,
    gap,
  });
  machine.previous = req;
  machine.previousAt = machine.now;
  recorders.set(machine.turn, recorder);
}

const recorders = new Map<number, ReturnType<CacheDiagnosticTracker>>();

function expectedCauses(
  pending: Pending,
  usage: TokenUsage,
  prompt: number,
): ReadonlyArray<string | undefined> {
  if (pending.ttl === "none") {
    return ["caching-disabled"];
  }

  if (belowMinimum(pending, usage, prompt)) {
    return ["below-minimum"];
  }

  if (pending.change === "first") {
    return ["first"];
  }

  const previousTtl = pending.previousTtl ?? "5m";

  if (previousTtl !== "none" && (pending.gap ?? 0) > TTL_MS[previousTtl]) {
    return ["ttl-expired"];
  }

  return pending.change === "appended" ? ["lookback", undefined] : ["prefix-changed"];
}

function belowMinimum(pending: Pending, usage: TokenUsage, prompt: number): boolean {
  const minimum = MINIMUMS.get(pending.model);
  const cold = usage.cacheRead === 0 && usage.cacheWrite === 0;

  return minimum !== undefined && prompt > 0 && prompt < minimum && cold;
}

function checkUsage(usage: TokenUsage, pending: Pending, event: CacheUsageDiagnostic): void {
  const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
  assert.equal(event.turn, pending.turn);
  assert.equal(event.promptTokens, prompt);
  assert.ok(event.cacheReadPercent >= 0 && event.cacheReadPercent <= 100);
  assert.equal(
    event.cacheReadPercent,
    prompt === 0 ? 0 : Math.round((usage.cacheRead / prompt) * 10_000) / 100,
  );
  assert.equal(event.minimumCacheableTokens, MINIMUMS.get(pending.model));
  const low = prompt === 0 || usage.cacheRead * 2 < prompt;

  if (prompt === 0) {
    assert.equal(event.cacheReadPercent, 0);
  }

  assert.equal(event.possibleCollapse, prompt >= 20_000 && low);

  if (low) {
    assert.ok(expectedCauses(pending, usage, prompt).includes(event.likelyMissCause));
  } else {
    assert.equal(event.likelyMissCause, undefined);
  }
}

function report(machine: Machine, index: number, usage: TokenUsage): void {
  const [pending] = machine.pending.splice(index, 1);
  assert.ok(pending);
  const before = machine.events.length;
  recorders.get(pending.turn)?.(usage);
  assert.equal(machine.events.length, before + 1);
  const event = machine.events.at(-1);
  assert.equal(event?.type, "usage");
  checkUsage(usage, pending, event);
}

function drawTokens(tc: TestCase, name: string): number {
  return tc.draw(
    oneOf(
      just(0),
      sampledFrom([19_999, 20_000, 20_001, 10_000, 5000]),
      integers({ minValue: 0, maxValue: 1000 }),
      integers({ minValue: 0, maxValue: 2_000_000 }),
    ),
    name,
  );
}

function drawRequest(tc: TestCase): Req {
  return { ...drawSettings(tc), blocks: drawBlocks(tc) };
}

function ensureRequest(tc: TestCase, machine: Machine): Req {
  if (machine.previous === undefined) {
    submit(machine, drawRequest(tc));
  }

  return previousOf(machine);
}

function rewriteBlocks(tc: TestCase, previous: Req): ReadonlyArray<PromptBlock> {
  if (previous.blocks.length === 0) {
    return [drawBlock(tc)];
  }

  const at = tc.draw(integers({ minValue: 0, maxValue: previous.blocks.length - 1 }));

  return previous.blocks.map((block, index) => (index === at ? drawBlock(tc) : block));
}

const machineSpec: stateful.StateMachine<Machine> = {
  rules: {
    fresh: (tc, machine) => {
      submit(machine, drawRequest(tc));
    },
    identical: (tc, machine) => {
      submit(machine, ensureRequest(tc, machine));
      const request = lastRequest(machine);
      assert.equal(request.prefixChange, "appended");
      assert.equal(request.commonPrefixBlocks, request.blocks);
    },
    extend: (tc, machine) => {
      const previous = ensureRequest(tc, machine);
      submit(machine, { ...previous, blocks: [...previous.blocks, drawBlock(tc)] });
    },
    rewrite: (tc, machine) => {
      const previous = ensureRequest(tc, machine);
      submit(machine, { ...previous, blocks: rewriteBlocks(tc, previous) });
    },
    retune: (tc, machine) => {
      submit(machine, { ...ensureRequest(tc, machine), ...drawSettings(tc) });
    },
    tick: (tc, machine) => {
      const ms = tc.draw(sampledFrom([0, 1000, 300_000, 300_001, 3_600_000, 3_600_001]));
      machine.clock.time += ms;
      machine.now += ms;
    },
    report: (tc, machine) => {
      if (machine.pending.length === 0) {
        submit(machine, drawRequest(tc));
      }

      const index = tc.draw(integers({ minValue: 0, maxValue: machine.pending.length - 1 }));
      const boundary = tc.draw(booleans(), "boundary");
      report(
        machine,
        index,
        boundary
          ? {
              input: tc.draw(sampledFrom([19_999, 20_000, 20_001]), "input"),
              output: drawTokens(tc, "output"),
              cacheRead: 0,
              cacheWrite: 0,
            }
          : {
              input: drawTokens(tc, "input"),
              output: drawTokens(tc, "output"),
              cacheRead: drawTokens(tc, "cacheRead"),
              cacheWrite: drawTokens(tc, "cacheWrite"),
            },
      );
    },
  },
};

describe("cache tracker properties", () => {
  test(
    "request and usage diagnostics follow an independent model across any call sequence",
    () => {
      assertHegel(settings, (tc) => {
        recorders.clear();
        assert.equal(recorders.size, 0);
        stateful.run(tc, machineSpec, createMachine());
      });
    },
    propertyTimeout(60_000),
  );
});

const warmWrite = { input: 10_000, output: 0, cacheRead: 0, cacheWrite: 1024 };
const coldRead = { ...warmWrite, cacheWrite: 0 };
const privateText = "synthetic-private-preamble";
const privateImage = "synthetic-private-image";
const privateTools = "synthetic-private-tools";
const preamble = { text: privateText, images: [] };

function markRequest(
  machine: Machine,
  promptBlocks: ReadonlyArray<PromptBlock>,
  cacheBreakpoints: ReadonlyArray<number>,
  ttl: Ttl,
) {
  const reportUsage = machine.tracker(
    "claude/sonnet",
    { promptBlocks, cacheBreakpoints, toolDescription: privateTools },
    { ttl },
  );
  const request = lastRequest(machine);
  assert.deepEqual(request.breakpoints, cacheBreakpoints);
  return { reportUsage, request };
}

function missCause(machine: Machine, reportUsage: ReturnType<CacheDiagnosticTracker>) {
  reportUsage(coldRead);
  const usage = machine.events.at(-1);
  assert.equal(usage?.type, "usage");
  return usage.likelyMissCause;
}

function checkFingerprints(before: CacheRequestDiagnostic, after: CacheRequestDiagnostic) {
  for (const fingerprint of [
    after.contentFingerprint,
    after.systemFingerprint,
    after.reusablePrefixFingerprint,
    after.toolsFingerprint,
  ]) {
    assert.match(fingerprint ?? "", /^[0-9a-f]{16}$/u);
  }
  assert.equal(after.systemFingerprint, before.systemFingerprint);
  assert.equal(after.toolsFingerprint, before.toolsFingerprint);
  assert.notEqual(after.contentFingerprint, before.contentFingerprint);
}

function withImage(suffix: string): PromptBlock {
  return {
    text: "same text",
    images: [{ mediaType: "image/png", data: `${privateImage}-${suffix}` }],
  };
}

function checkChangedImage(machine: Machine, blocks: ReadonlyArray<PromptBlock>, ttl: Ttl) {
  const { request: original } = markRequest(machine, [...blocks, withImage("a")], [0], ttl);
  const { request: changed } = markRequest(machine, [...blocks, withImage("b")], [0], ttl);
  checkFingerprints(original, changed);
  assert.equal(changed.commonPrefixBlocks, blocks.length);
  assert.equal(changed.reusablePrefixFingerprint, original.reusablePrefixFingerprint);
  const dumped = JSON.stringify(machine.events);
  for (const canary of [privateText, privateImage, privateTools]) {
    assert.ok(!dumped.includes(canary));
  }
}

const distances = [19, 20, 21] as const;
const timeEdges = ["boundary", "expired", "disabled"] as const;

function checkLookback(
  tc: TestCase,
  hit: (label: `${(typeof distances)[number]}` | (typeof timeEdges)[number]) => void,
) {
  const distance = tc.draw(sampledFrom(distances), "wire distance");
  const images = tc.draw(integers({ minValue: 2, maxValue: 8 }), "images in an appended entry");
  const ttl = tc.draw(sampledFrom(["5m", "1h"] as const), "prior write TTL");
  const edge = tc.draw(sampledFrom(timeEdges), "elapsed case");
  const machine = createMachine();
  const prior = markRequest(machine, [preamble], [0], ttl);
  prior.reportUsage(warmWrite);
  machine.clock.time = TTL_MS[ttl] + Number(edge === "expired");

  const entries = Array.from({ length: distance - images }, (_, i) => ({
    text: `entry ${i}`,
    images:
      i === 0
        ? Array.from({ length: images }, () => ({ mediaType: "image/png", data: privateImage }))
        : [],
  }));
  const current = markRequest(
    machine,
    [preamble, ...entries],
    [entries.length],
    edge === "disabled" ? "none" : ttl,
  );
  checkFingerprints(prior.request, current.request);
  assert.equal(current.request.commonPrefixBlocks, 1);
  assert.notEqual(
    current.request.reusablePrefixFingerprint,
    prior.request.reusablePrefixFingerprint,
  );
  assert.equal(
    missCause(machine, current.reportUsage),
    {
      boundary: distance <= 20 ? undefined : "lookback",
      expired: "ttl-expired",
      disabled: "caching-disabled",
    }[edge],
  );
  if (edge === "boundary") {
    hit(`${distance}`);
  }
  hit(edge);
  checkChangedImage(machine, [preamble, ...entries], ttl);
}

function transitionedCause(prior: Ttl, current: Ttl, elapsed: number) {
  const machine = createMachine();
  markRequest(machine, [preamble], [0], prior).reportUsage(warmWrite);
  machine.clock.time = elapsed;
  return missCause(machine, markRequest(machine, [preamble], [0], current).reportUsage);
}

const observed = [
  { label: "not observed", model: undefined, minimum: 512 },
  { label: "known observation", model: "claude-haiku-4-5-20251001", minimum: 4096 },
  { label: "unknown observation", model: "synthetic-private-observed", minimum: undefined },
] as const;

const emptyQuery = queryDiagnostics({
  outcome: "failed",
  modelUsage: {},
  assistantToolUses: 0,
  maxAssistantToolUses: 0,
  errorToolResults: 0,
  invalidGatewayCalls: 0,
  unexpectedToolCalls: 0,
  fallbackCalls: 0,
});

function checkCompletion(tc: TestCase, hit: (label: (typeof observed)[number]["label"]) => void) {
  const machine = createMachine();
  const requestCount = tc.draw(integers({ minValue: 2, maxValue: 5 }), "requests");
  const delayed = tc.draw(integers({ minValue: 1, maxValue: requestCount - 1 }), "delayed turn");
  const observation = tc.draw(sampledFrom(observed), "observed model");
  const usage = { input: 1000, output: drawTokens(tc, "output"), cacheRead: 0, cacheWrite: 0 };
  const requests = Array.from(
    { length: requestCount },
    () => markRequest(machine, [preamble], [0], "5m").reportUsage,
  );
  requests.at(-1)?.(
    usage,
    observation.model === undefined ? {} : { observedModel: observation.model },
  );
  const last = machine.events.at(-1);
  assert.equal(last?.type, "usage");
  assert.equal(last.turn, requestCount);
  assert.equal(last.minimumCacheableTokens, observation.minimum);
  assert.equal(
    last.likelyMissCause,
    observation.label === "known observation" ? "below-minimum" : undefined,
  );
  const reportDelayed = requests[delayed - 1];
  assert.ok(reportDelayed);
  reportDelayed(undefined, { query: emptyQuery });
  assert.deepEqual(machine.events.at(-1), { type: "query", turn: delayed, query: emptyQuery });
  reportDelayed(undefined);
  assert.equal(machine.events.length, requestCount + 2);
  assert.ok(!JSON.stringify(machine.events).includes("synthetic-private-observed"));
  hit(observation.label);
}

describe("cache diagnostic breakpoint and completion traces", () => {
  test("breakpoint diagnostics use wire distance and fingerprint only reusable content", async () => {
    await reachRun(propertySettings(130), ["19", "20", "21", ...timeEdges], checkLookback);
  });

  test("TTL attribution follows the previous write across retention changes", () => {
    assert.deepEqual(
      [transitionedCause("5m", "1h", 300_001), transitionedCause("1h", "5m", 300_001)],
      ["ttl-expired", undefined],
    );
  });

  test.fails("an explicitly unmarked request is diagnosed as caching-disabled", () => {
    const machine = createMachine();
    const { reportUsage } = markRequest(machine, [preamble], [], "5m");
    assert.equal(missCause(machine, reportUsage), "caching-disabled");
  });

  test("late completion retains its originating turn and does not invent usage", async () => {
    await reachRun(
      propertySettings(95),
      observed.map(({ label }) => label),
      checkCompletion,
    );
  });
});
