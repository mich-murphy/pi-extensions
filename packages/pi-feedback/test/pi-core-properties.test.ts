import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import {
  booleans,
  floats,
  integers,
  sampledFrom,
  weightedBooleans,
} from "@hegeldev/hegel/generators";
import type { Types } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import type { Group } from "../queue.ts";
import { isOutsideService } from "../verdict.ts";
import { report, signal, verdictEvent, withoutClassifierEvents } from "./events.ts";
import type { SignalOptions } from "./events.ts";

const OWNERS = ["pi-claude", "unattributed"] as const;
const FINGERPRINTS = ["bash: ls: unrecognized option", "read: ENOENT"] as const;
const TOOLS = ["bash", "read", "webfetch"] as const;
const ERRORS = [
  "ls: unrecognized option",
  "Connection refused by learn.microsoft.com",
  "Request failed (404 Not Found)",
] as const;
const SESSIONS = ["a", "b", "c"] as const;
const settings = propertySettings(200);

type Drawn = {
  readonly events: ReadonlyArray<LedgerEvent>;
  readonly records: ReadonlyArray<Extract<LedgerEvent, { readonly type: "signal" }>>;
};

function drawScore(tc: TestCase, label: string): number {
  return tc.draw(floats({ minValue: 0, maxValue: 1 }), label);
}

function drawEvents(tc: TestCase): Drawn {
  const count = tc.draw(integers({ minValue: 0, maxValue: 12 }), "count");
  const records: Array<Extract<LedgerEvent, { readonly type: "signal" }>> = [];
  const verdicts: Array<LedgerEvent> = [];

  for (let n = 1; n <= count; n += 1) {
    const fingerprint = tc.draw(sampledFrom([...FINGERPRINTS]), "fingerprint");
    const piPath = tc.draw(weightedBooleans(0.8), "piPath");
    const batchOrdered = tc.draw(weightedBooleans(0.2), "batchOrdered");

    const options: Types.Mutable<SignalOptions> = {
      n,
      session: tc.draw(sampledFrom([...SESSIONS]), "session"),
      owner: OWNERS[tc.draw(weightedBooleans(0.7), "unattributed") ? 1 : 0],
      fingerprint,
      tool: tc.draw(sampledFrom([...TOOLS]), "tool"),
      error: tc.draw(sampledFrom([...ERRORS]), "error"),
    };

    if (piPath) {
      options.evidence = "pi-path";
      options.pathExisted = tc.draw(weightedBooleans(0.8), "pathExisted");
    }

    if (batchOrdered) {
      options.cause = "parallel-batch";
    }

    const made = signal(options);
    assert.ok(made.type === "signal");
    records.push(made);

    if (tc.draw(booleans(), "verdict")) {
      verdicts.push(
        verdictEvent(100 + n, fingerprint, {
          harnessPath: drawScore(tc, "harnessPath"),
          outsideService: drawScore(tc, "outsideService"),
        }),
      );
    }
  }

  return { events: [...records, ...verdicts], records };
}

function recordsOf(group: Group, records: Drawn["records"]) {
  return records.filter(
    (record) => record.owner === group.owner && record.fingerprint === group.fingerprint,
  );
}

describe("Pi core label properties", () => {
  test("only labels unattributed groups whose every record names a Pi path", () => {
    assertHegel(settings, (tc) => {
      const { events, records } = drawEvents(tc);

      for (const group of deriveGroups(events).filter((candidate) => candidate.piCore)) {
        const own = recordsOf(group, records);
        assert.equal(group.owner, "unattributed");
        assert.ok(group.sessions >= 2);
        assert.ok(own.every((record) => record.evidence === "pi-path"));
        assert.ok(own.every((record) => record.pathExisted === true));
        assert.ok(own.every((record) => record.cause === undefined));
      }
    });
  });

  test("never makes a Pi core group ready", () => {
    assertHegel(settings, (tc) => {
      const { events } = drawEvents(tc);
      const piCore = deriveGroups(events).filter((group) => group.piCore);
      assert.ok(piCore.every((group) => !group.ready));
    });
  });

  test("never labels a group Pi core that holds an outside-service record", () => {
    assertHegel(settings, (tc) => {
      const { events, records } = drawEvents(tc);

      for (const group of deriveGroups(events).filter((candidate) => candidate.piCore)) {
        assert.ok(recordsOf(group, records).every((record) => !isOutsideService(record)));
      }
    });
  });

  test.each([
    { tool: "mcp__exa__web_search_exa", excluded: 1 },
    { tool: "mcp__exa__web_fetch_exa", excluded: 1 },
    { tool: "mcp__parallel__web_search", excluded: 1 },
    { tool: "mcp__parallel__web_fetch", excluded: 1 },
    { tool: "mcp__linear__list_issues", excluded: 0 },
  ])("counts HTTP 5xx from $tool as expected", ({ tool, excluded }) => {
    assertHegel(settings, (tc) => {
      const status = tc.draw(integers({ minValue: 500, maxValue: 599 }), "HTTP status");
      const [group] = deriveGroups([signal({ n: 1, session: "a", tool, error: `HTTP ${status}` })]);
      assert.equal(group?.excluded, excluded);
      assert.equal(group?.records, 1 - excluded);
    });
  });

  test("ignores older verdicts", () => {
    assertHegel(settings, (tc) => {
      const { events } = drawEvents(tc);
      assert.deepEqual(deriveGroups(events), deriveGroups(withoutClassifierEvents(events)));
    });
  });
});

const vetoes = [
  "none",
  "path missing",
  "unmarked",
  "one session",
  "batch",
  "outside",
  "command exit",
  "owned",
] as const;

function evidenceSignal(n: number, session: string, options: Partial<SignalOptions> = {}) {
  return signal({
    n,
    session,
    owner: "unattributed",
    evidence: "pi-path",
    pathExisted: true,
    ...options,
  });
}

function checkVeto(tc: TestCase, hit: Hit<(typeof vetoes)[number]>) {
  const veto = tc.draw(sampledFrom(vetoes), "veto");
  const n = tc.draw(integers({ minValue: 1, maxValue: 99 }), "first record id");
  const owner = veto === "owned" ? "pi-claude" : "unattributed";
  const first = evidenceSignal(n, "a", { owner });
  const second = evidenceSignal(n + 1, veto === "one session" ? "a" : "b", { owner });
  const { evidence: _evidence, pathExisted: _exists, ...unmarked } = second;
  const variants = {
    none: second,
    "path missing": { ...second, pathExisted: false },
    unmarked,
    "one session": second,
    batch: evidenceSignal(n + 2, "c", { cause: "parallel-batch" }),
    outside: evidenceSignal(n + 2, "c", { tool: "webfetch", error: "HTTP 503" }),
    "command exit": evidenceSignal(n + 2, "c", {
      tool: "bash",
      error: "Command exited with code 1",
    }),
    owned: second,
  };
  const events =
    veto === "batch" || veto === "outside" || veto === "command exit"
      ? [first, second, variants[veto]]
      : [first, variants[veto]];
  const groups = deriveGroups(events);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.piCore, veto === "none");
  if (veto !== "owned") {
    assert.equal(groups[0]?.ready, false);
  }
  hit(veto);
}

const providerCases = ["single", "unanimous", "first", "middle", "last", "wrong tool"] as const;

function checkProviders(tc: TestCase, hit: Hit<(typeof providerCases)[number]>) {
  const variant = tc.draw(sampledFrom(providerCases), "aggregate case");
  const count =
    variant === "single" ? 1 : tc.draw(integers({ minValue: 3, maxValue: 7 }), "providers");
  const inside = {
    single: -1,
    unanimous: -1,
    first: 0,
    middle: Math.floor(count / 2),
    last: count - 1,
    "wrong tool": -1,
  }[variant];
  const attempts = Array.from({ length: count }, (_, i) => {
    const error =
      i === inside
        ? tc.draw(
            sampledFrom(["invalid response (missing results)", "key rejected (HTTP 401)"]),
            "inside failure",
          )
        : tc.draw(
            sampledFrom([
              "rejected (HTTP 503)",
              "getaddrinfo ENOTFOUND host.invalid",
              "timed out after 3s",
            ]),
            "outside failure",
          );
    return `provider-${i}: ${error}`;
  });
  const tool = variant === "wrong tool" ? "websearch_preview" : "websearch";
  const error = `All search providers failed (${attempts.join("; ")}).`;
  assert.equal(
    isOutsideService(signal({ n: 1, session: "a", tool, error })),
    inside === -1 && variant !== "wrong tool",
  );
  hit(variant);
}

const OUTSIDE_NETWORK_TOOLS = [
  "webfetch",
  "websearch",
  "mcp__exa__web_search_exa",
  "mcp__exa__web_fetch_exa",
  "mcp__parallel__web_search",
  "mcp__parallel__web_fetch",
] as const;

const NON_NETWORK_TOOLS = ["bash", "read", "mcp__linear__list_issues"] as const;

const SERVICE_QUOTA_ERRORS = [
  "Error fetching URL(s): https://example.com/a: CRAWL_NOT_FOUND",
  "Error executing tool web_search: 402: Insufficient credit in account",
] as const;

const OUTSIDE_EXCLUSION_REACH = ["network-excluded", "non-network-kept"] as const;

function checkOutsideQuotaExclusions(
  tc: TestCase,
  hit: Hit<(typeof OUTSIDE_EXCLUSION_REACH)[number]>,
) {
  const isNetwork = tc.draw(booleans(), "network tool");
  const tool = tc.draw(
    sampledFrom(isNetwork ? [...OUTSIDE_NETWORK_TOOLS] : [...NON_NETWORK_TOOLS]),
    "tool",
  );
  const error = tc.draw(sampledFrom([...SERVICE_QUOTA_ERRORS]), "error");
  const event = signal({ n: 1, session: "a", tool, error });
  assert.equal(isOutsideService(event), isNetwork);
  const [group] = deriveGroups([event]);
  assert.equal(group?.excluded, isNetwork ? 1 : 0);
  assert.equal(group?.records, isNetwork ? 0 : 1);
  hit(isNetwork ? "network-excluded" : "non-network-kept");
}

const LIVE_BASH = { excluded: 0, records: 2, sessions: 2, rank: 4, ready: false };
const EXCLUDED_BASH = { excluded: 2, records: 0, sessions: 0, rank: 0, ready: false };

function bashErrors(tc: TestCase) {
  const code = tc.draw(integers({ minValue: 1, maxValue: 255 }), "exit code");
  const seconds = tc.draw(integers({ minValue: 1, maxValue: 600 }), "timeout seconds");
  const output = tc.draw(sampledFrom(["", "check failed\n\n"]), "command output");
  const exit = `Command exited with code ${code}`;

  return {
    "command exit": `${output}${exit}`,
    timeout: `${output}Command timed out after ${seconds} seconds`,
    abort: `${output}Command aborted`,
    "no exit code": `${output}Command terminated without an exit code`,
    "owned exit": `ls: cannot access '/private/tmp/claude-501/run/scratchpad': No such file or directory\n\n${exit}`,
    "truncated output": `${output}check fai…`,
    "exit text in command output": `${output}${exit}\n\nCommand aborted`,
  };
}

const bashCases: ReadonlyArray<{
  readonly kind: keyof ReturnType<typeof bashErrors>;
  readonly expected: typeof LIVE_BASH;
  readonly index: number;
  readonly owner?: string;
}> = [
  { kind: "command exit", expected: EXCLUDED_BASH, index: 1 },
  { kind: "timeout", expected: LIVE_BASH, index: 0 },
  { kind: "abort", expected: LIVE_BASH, index: 0 },
  { kind: "no exit code", expected: LIVE_BASH, index: 0 },
  { kind: "owned exit", expected: { ...LIVE_BASH, ready: true }, index: 0, owner: "pi-claude" },
  { kind: "truncated output", expected: LIVE_BASH, index: 0 },
  { kind: "exit text in command output", expected: LIVE_BASH, index: 0 },
];

describe("bash exit exclusion properties", () => {
  test.each(bashCases)(
    "counts $kind signals as expected",
    ({ kind, owner = "unattributed", expected, index }) => {
      assertHegel(settings, (tc) => {
        const fingerprint = "bash: test command";
        const error = bashErrors(tc)[kind];
        const records = ["a", "b"].map((session, i) =>
          signal({ n: i + 1, session, owner, tool: "bash", error, fingerprint }),
        );
        const groups = deriveGroups([...records, signal({ n: 3, session: "a", owner })]);
        expect(groups[index]).toMatchObject({ fingerprint, ...expected });
      });
    },
  );
});

describe("pi core properties", () => {
  test("excludes CRAWL_NOT_FOUND and insufficient credit only for network tools", async () =>
    reachRun(settings, OUTSIDE_EXCLUSION_REACH, checkOutsideQuotaExclusions));

  test("labels a repeated Pi-path signal group exactly when no veto applies", async () =>
    reachRun(settings, vetoes, checkVeto));

  test("requires outside errors from every websearch provider, not just the first attempts", async () =>
    reachRun(settings, providerCases, checkProviders));

  test("does not label two explicit reports with path evidence as Pi core", () => {
    const records = ["a", "b"].map((session, index) => ({
      ...report({ n: index + 1, session, owner: "unattributed", fingerprint: "read/workaround" }),
      component: "read",
      actual: "Read failed at /fixture/agent/sessions/thread.jsonl",
      evidence: "pi-path" as const,
      pathExisted: true,
    }));
    const [group] = deriveGroups(records);
    assert.equal(group?.piCore, false);
  });
});
