import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, characters, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { readHistoryOutput, searchHistoryOutput } from "../history.ts";
import type { ReadOutput, SearchHit, SearchOutput } from "../history.ts";
import { EXPECTED_READ_OUTPUT, EXPECTED_SEARCH_OUTPUT } from "./fake-pi.ts";
import { clampLimit, headers, keptPosition, naiveNeedles, regexOf } from "./naive.ts";
import { assistant, newSession, toolResult, user } from "./session.ts";

const TERMS = [
  "alpha",
  "beta",
  "ledger",
  "TypeError",
  "pi-search/history.ts",
  "café",
  "İstanbul",
  "404",
  "x",
  "",
];

const FILLERS = ["", "", "filler ".repeat(480), "block ".repeat(520)];

const SEARCH_QUERIES = [
  "alpha",
  "beta",
  "ledger alpha",
  '"TypeError 404"',
  "pi-search/history.ts",
  "İstanbul",
  "missing_term_xyz",
  "",
  "   ",
  String.raw`/alpha\d*/i`,
  "/TypeError/",
  "/[unclosed/",
];

const LIMIT_CHOICES = [undefined, 0, 1, 2, 3.5, 6, 20, 30];
const WINDOW_CHOICES = [undefined, -1, 0, 1, 2, 6, 12];
const MAX_STEPS = 18;

const REACH_LABELS = [
  "hit before compaction",
  "hit after compaction",
  "tool_result hit",
  "error query",
  "read truncated",
  "read not found",
] as const;

type ReachLabel = (typeof REACH_LABELS)[number];

function buildBody(tc: TestCase, name: string): string {
  const prefix = tc.draw(sampledFrom(FILLERS), `${name} prefix`);
  const middle = tc.draw(arrays(sampledFrom(TERMS), { maxSize: 6 }), name).join(" ");
  const suffix = tc.draw(sampledFrom(FILLERS), `${name} suffix`);

  return `${prefix}${middle} ${suffix}`;
}

function isErrorQuery(query: string): boolean {
  try {
    const regex = regexOf(query);

    return regex === undefined && naiveNeedles(query).length === 0;
  } catch {
    return true;
  }
}

function entryPositions(branch: ReadonlyArray<SessionEntry>): ReadonlyMap<string, number> {
  return new Map(branch.map((entry, index) => [entry.id, index]));
}

function verifyScoresOrdered(hits: ReadonlyArray<SearchHit>): void {
  for (let i = 1; i < hits.length; i += 1) {
    const previous = hits[i - 1];
    const current = hits[i];
    assert.ok(previous !== undefined && current !== undefined);
    assert.ok(
      previous.score >= current.score,
      `score order violated: ${previous.score} < ${current.score}`,
    );
  }
}

function verifyExcerptsInText(text: string, hits: ReadonlyArray<SearchHit>): void {
  if (hits.length === 0) {
    return;
  }

  const blocks = text.split("\n\n").slice(1);
  assert.equal(blocks.length, hits.length);

  for (const [index, hit] of hits.entries()) {
    const excerptLine = (blocks[index] ?? "").split("\n")[1];
    assert.equal(excerptLine, `  ${hit.excerpt}`);
  }
}

function verifyReadResult(
  branch: ReadonlyArray<SessionEntry>,
  id: string,
  readOut: ReadOutput,
  hit: Hit<ReachLabel>,
): void {
  assert.equal(Value.Check(EXPECTED_READ_OUTPUT, readOut.data), true);
  const positions = entryPositions(branch);
  const kept = keptPosition(branch);

  if (!positions.has(id)) {
    assert.equal(readOut.data.found, false);
    assert.deepEqual(readOut.data.parts, []);
    assert.equal(readOut.data.truncated, false);
    hit("read not found");

    return;
  }

  assert.equal(readOut.data.found, true);
  assert.equal(readOut.data.truncated, readOut.text.includes("…[truncated at"));

  for (const part of readOut.data.parts) {
    const at = positions.get(part.id);
    assert.ok(at !== undefined, `read part id ${part.id} missing from branch`);
    assert.equal(part.beforeCompaction, at < kept);
  }

  if (readOut.data.truncated) {
    hit("read truncated");
  }
}

function verifySearchHits(
  branch: ReadonlyArray<SessionEntry>,
  output: SearchOutput,
  limit: number | undefined,
  hit: Hit<ReachLabel>,
): void {
  const { hits, total } = output.data;
  const shown = headers(output.text);
  const positions = entryPositions(branch);
  const kept = keptPosition(branch);

  assert.deepEqual(
    hits.map((item) => item.id),
    shown.map((item) => item.id),
  );
  assert.deepEqual(
    hits.map((item) => item.beforeCompaction),
    shown.map((item) => item.before),
  );
  assert.ok(hits.length <= clampLimit(limit));
  assert.ok(total >= hits.length);
  verifyScoresOrdered(hits);
  verifyExcerptsInText(output.text, hits);

  for (const item of hits) {
    const at = positions.get(item.id);
    assert.ok(at !== undefined, `hit id ${item.id} missing from branch`);
    assert.equal(item.beforeCompaction, at < kept);

    if (item.beforeCompaction) {
      hit("hit before compaction");
    } else if (kept > 0) {
      hit("hit after compaction");
    }

    if (item.source === "tool_result") {
      hit("tool_result hit");
    }

    const chained = readHistoryOutput(branch, { id: item.id });
    verifyReadResult(branch, item.id, chained, hit);
    assert.ok(chained.data.parts.some((part) => part.id === item.id));
  }
}

class OutputDriver {
  readonly session = newSession();
  toolCalls = 0;

  constructor(readonly hit: Hit<ReachLabel>) {
    user(this.session, "alpha ledger seed");
  }

  branch(): Array<SessionEntry> {
    return this.session.getBranch();
  }

  ids(): Array<string> {
    return this.branch().map((entry) => entry.id);
  }

  runSearch(tc: TestCase): void {
    const query = tc.draw(sampledFrom(SEARCH_QUERIES), "query");
    const limit = tc.draw(sampledFrom(LIMIT_CHOICES), "limit");
    const branch = this.branch();
    const output = searchHistoryOutput(branch, { query, limit });

    assert.equal(Value.Check(EXPECTED_SEARCH_OUTPUT, output.data), true);

    if (isErrorQuery(query)) {
      assert.deepEqual(output.data.hits, []);
      assert.equal(output.data.total, 0);
      assert.equal(output.data.error, output.text);
      this.hit("error query");

      return;
    }

    assert.equal(output.data.error, undefined);
    verifySearchHits(branch, output, limit, this.hit);
  }

  runRead(tc: TestCase): void {
    const branch = this.branch();
    const id = tc.draw(sampledFrom([...this.ids(), "unknown-id"]), "id");
    const before = tc.draw(sampledFrom(WINDOW_CHOICES), "before");
    const after = tc.draw(sampledFrom(WINDOW_CHOICES), "after");
    const readOut = readHistoryOutput(branch, { id, before, after });

    verifyReadResult(branch, id, readOut, this.hit);
  }
}

const outputMachine: stateful.StateMachine<OutputDriver> = {
  rules: {
    addUser: (tc, driver) => {
      user(driver.session, buildBody(tc, "user"));
    },
    addAssistant: (tc, driver) => {
      assistant(driver.session, buildBody(tc, "assistant"));
    },
    addToolTurn: (tc, driver) => {
      driver.toolCalls += 1;
      const callId = `tc-${driver.toolCalls}`;
      assistant(driver.session, "", [
        { id: callId, name: "bash", arguments: { command: buildBody(tc, "call") } },
      ]);
      toolResult(
        driver.session,
        callId,
        "bash",
        buildBody(tc, "result"),
        tc.draw(booleans(), "isError"),
      );
    },
    addCompaction: (tc, driver) => {
      const kept = tc.draw(sampledFrom([...driver.ids(), "missing-kept"]), "kept");
      driver.session.appendCompaction(buildBody(tc, "summary"), kept, 100);
    },
    branchHistory: (tc, driver) => {
      const target = tc.draw(sampledFrom(driver.ids()), "target");

      if (tc.draw(booleans(), "summarize")) {
        driver.session.branchWithSummary(target, buildBody(tc, "branch"));
      } else {
        driver.session.branch(target);
      }
    },
    querySearch: (tc, driver) => {
      driver.runSearch(tc);
    },
    queryRead: (tc, driver) => {
      driver.runRead(tc);
    },
  },
};

function astralRun(tc: TestCase, length: number): string {
  const character = tc.draw(characters({ minCodepoint: 0x1_00_00 }));
  const prefix = tc.draw(booleans()) ? "a" : "";

  return prefix + character.repeat(Math.ceil(length / 2));
}

describe("search structured output properties", () => {
  test("search excerpts preserve Unicode at both edges of ranked windows", () => {
    assertHegel(propertySettings(), (tc) => {
      const session = newSession();
      const count = tc.draw(integers({ minValue: 1, maxValue: 6 }));

      for (let i = 0; i < count; i++) {
        const offset = tc.draw(integers({ minValue: 0, maxValue: 1600 }));
        user(session, `${astralRun(tc, offset)}needle${i}${astralRun(tc, 1600)}`);
      }
      const output = searchHistoryOutput(session.getBranch(), {
        query: tc.draw(sampledFrom(["needle", "/needle/u"])),
      });

      assert.equal(output.data.hits.length, count);
      for (const hit of output.data.hits) {
        assert.ok(hit.excerpt.includes("needle"));
        assert.ok(hit.excerpt.isWellFormed(), "split scalar in ranked excerpt");
      }
      assert.ok(output.text.isWellFormed());
    });
  });

  test.each([
    {
      side: "call",
      marker: "← call example:",
      call: (body: string) => body,
      result: () => "needle",
    },
    { side: "result", marker: "→ result:", call: () => "needle", result: (body: string) => body },
  ])("linked $side preview preserves Unicode", ({ marker, call, result }) => {
    assertHegel(propertySettings(), (tc) => {
      const session = newSession();
      const body = astralRun(tc, tc.draw(integers({ minValue: 0, maxValue: 480 })));
      assistant(session, "", [{ id: "pair", name: "example", arguments: { value: call(body) } }]);
      toolResult(session, "pair", "example", result(body));
      const output = searchHistoryOutput(session.getBranch(), { query: "needle" });

      assert.ok(output.text.includes(marker));
      assert.ok(output.text.isWellFormed(), "split scalar in linked preview");
    });
  });

  test("read parts preserve Unicode when clipped", () => {
    assertHegel(propertySettings(), (tc) => {
      const session = newSession();
      const body = astralRun(tc, tc.draw(integers({ minValue: 0, maxValue: 6000 })));
      const id = user(session, body);
      const output = readHistoryOutput(session.getBranch(), { id });
      const part = output.data.parts[0];

      assert.ok(part);
      assert.equal(part.id, id);
      assert.ok(part.text.isWellFormed(), "split scalar in read part");
      assert.ok(body.startsWith(part.text));
      assert.equal(part.truncated, part.text.length < body.length);
      assert.ok(output.text.isWellFormed());
    });
  });

  test("a truncated read window preserves Unicode across intact parts", () => {
    assertHegel(propertySettings(), (tc) => {
      const session = newSession();
      const id = user(session, "a".repeat(3000));
      user(session, "b".repeat(3000));
      user(session, astralRun(tc, 2998));
      const output = readHistoryOutput(session.getBranch(), { id, after: 2 });

      assert.equal(output.data.parts.length, 3);
      for (const part of output.data.parts) {
        assert.equal(part.truncated, false);
        assert.ok(part.text.isWellFormed());
      }
      assert.ok(output.data.truncated);
      assert.ok(output.text.isWellFormed(), "split scalar at total read budget");
    });
  });

  test(
    "searchHistoryOutput and readHistoryOutput match text, schemas, ordering, compaction flags, errors and chaining",
    async () => {
      const hits = await reachRun(propertySettings(), REACH_LABELS, (tc, hit) => {
        stateful.run(tc, outputMachine, new OutputDriver(hit), { stepCount: MAX_STEPS });
      });

      expect(hits.size).toBe(REACH_LABELS.length);
    },
    propertyTimeout(30_000),
  );
});
