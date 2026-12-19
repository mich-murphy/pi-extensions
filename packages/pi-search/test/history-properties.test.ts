import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { stateful } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  integers,
  sampledFrom,
  text as unicodeText,
} from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { readHistoryOutput, searchHistoryOutput, warmIndex } from "../history.ts";
import {
  clampLimit,
  clampNeighbours,
  headers,
  keptPosition,
  matchCount,
  naiveCount,
  naiveFold,
  naiveNeedles,
  naiveParts,
  regexOf,
} from "./naive.ts";
import type { Header } from "./naive.ts";
import { assistant, newSession, toolResult, user } from "./session.ts";

const WORDS = [
  "led",
  "ledger",
  "Ledgers",
  "ledgerledger",
  "append_event",
  "TypeError",
  "pi-retry/index.ts",
  "24543",
  "café",
  "İstanbul",
  "ΟΔΟΣ",
  "a.b",
  "x",
  "",
  "line\r\nbreak",
  " ",
  "﻿",
];

const PADS = ["", "", "pad ".repeat(600), `${"İ".repeat(2500)} `];

const QUERIES = [
  "ledger",
  "led",
  "Ledgers",
  "ledger led",
  '"append_event TypeError"',
  "pi-retry/index.ts",
  "dger",
  "İstanbul",
  "istanbul",
  "ΟΔΟΣ",
  "zzz",
  "",
  "  ",
  String.raw`/ledger\d*/`,
  "/typeerror/i",
  "/İ/",
  "/y*/",
  "/(/",
];

const LIMITS = [undefined, 0, 1, 2, 2.7, 6, 20, 25, -3];
const NEIGHBOURS = [undefined, -1, 0, 1, 2, 2.5, 10, 11];
const LONG_PART = 1600;
const STEPS = 20;

const LABELS = [
  "text query matched",
  "regex query matched",
  "invalid regex",
  "empty query",
  "no match",
  "hit before compaction",
  "hit after compaction",
  "cut top excerpt",
  "long part with İ before a match ranked first",
  "search after branch switch over an indexed branch",
  "search after partial warm-up",
  "search after appending to an indexed branch",
  "read of a missing id",
  "read window clipped at branch start",
  "read truncated",
] as const;

type Label = (typeof LABELS)[number];

function drawText(tc: TestCase, label: string): string {
  const lead = tc.draw(sampledFrom(PADS), `${label} lead`);
  const words = tc.draw(arrays(sampledFrom(WORDS), { maxSize: 8 }), label).join(" ");
  const trail = tc.draw(sampledFrom(PADS), `${label} trail`);

  return `${lead}${words} ${trail}`;
}

function stripEllipses(text: string): string {
  return text.replace(/^…/u, "").replace(/…$/u, "");
}

function topExcerpt(output: string, id: string): string {
  const lines = output.split("\n");
  const at = lines.findIndex((line) => line.startsWith(`[${id}]`));

  return (lines[at + 1] ?? "").slice(2);
}

function iBeforeMatch(parts: ReadonlyArray<string>, needles: ReadonlyArray<string>): boolean {
  return parts.some((part) => {
    const folded = naiveFold(part);
    const dotted = folded.indexOf("İ");

    return (
      part.length > LONG_PART &&
      dotted >= 0 &&
      needles.some((needle) => folded.indexOf(needle) > dotted)
    );
  });
}

class Driver {
  readonly session = newSession();
  calls = 0;
  indexed = false;
  branched = false;
  partial = false;
  appended = false;

  constructor(readonly hit: Hit<Label>) {
    user(this.session, "ledger start");
  }

  branch(): Array<SessionEntry> {
    return this.session.getBranch();
  }

  ids(): Array<string> {
    return this.branch().map((entry) => entry.id);
  }

  noteAppend(): void {
    this.appended ||= this.indexed;
  }

  reached(): void {
    if (this.branched) {
      this.hit("search after branch switch over an indexed branch");
    }

    if (this.partial) {
      this.hit("search after partial warm-up");
    }

    if (this.appended) {
      this.hit("search after appending to an indexed branch");
    }

    this.indexed = true;
    this.branched = false;
    this.partial = false;
    this.appended = false;
  }

  checkMarkers(branch: ReadonlyArray<SessionEntry>, shown: ReadonlyArray<Header>): void {
    const kept = keptPosition(branch);
    const position = new Map(branch.map((entry, at) => [entry.id, at]));

    for (const header of shown) {
      const at = position.get(header.id) ?? -1;
      assert.ok(at >= 0, `unknown id ${header.id}`);
      assert.equal(header.before, at < kept, `entry ${at} with kept ${kept}`);

      if (header.before) {
        this.hit("hit before compaction");
      } else if (kept > 0) {
        this.hit("hit after compaction");
      }
    }
  }

  checkTop(branch: ReadonlyArray<SessionEntry>, query: string, output: string, top: Header): void {
    const raw = topExcerpt(output, top.id);
    const excerpt = stripEllipses(raw);
    const regex = regexOf(query);
    const needles = naiveNeedles(query);

    if (raw !== excerpt) {
      this.hit("cut top excerpt");
    }

    if (regex === undefined) {
      const entry = branch.find((candidate) => candidate.id === top.id);
      if (entry !== undefined && iBeforeMatch(naiveParts(entry), needles)) {
        this.hit("long part with İ before a match ranked first");
      }
      assert.ok(
        needles.some((needle) => naiveFold(excerpt).includes(needle)),
        `no needle of ${JSON.stringify(needles)} in the top excerpt`,
      );
      this.hit("text query matched");
    } else {
      assert.ok(regex.test(excerpt), `${String(regex)} not in the top excerpt`);
      this.hit("regex query matched");
    }
  }

  search(tc: TestCase): void {
    const query = tc.draw(sampledFrom(QUERIES), "query");
    const limit = tc.draw(sampledFrom(LIMITS), "limit");
    const branch = this.branch();
    const output = searchHistoryOutput(branch, { query, limit }).text;
    tc.note(output.slice(0, 600));
    assert.equal(output, searchHistoryOutput(structuredClone(branch), { query, limit }).text);
    this.reached();

    if (output.startsWith("Invalid regex")) {
      assert.throws(() => regexOf(query));
      this.hit("invalid regex");
      return;
    }

    if (output === "Empty query.") {
      assert.deepEqual(naiveNeedles(query), []);
      this.hit("empty query");
      return;
    }

    const prior = searchHistoryOutput(branch, { query, limit, priorUserOnly: true }).data;
    const users = branch
      .slice(0, keptPosition(branch))
      .filter((entry) => entry.type === "message" && entry.message.role === "user");
    assert.equal(prior.total, naiveCount(users, query));
    assert.ok(prior.hits.every((hit) => users.some((entry) => entry.id === hit.id)));
    assert.equal(prior.hits.length > 0, prior.total > 0);

    const count = matchCount(output);
    const shown = headers(output);
    assert.equal(count, naiveCount(branch, query));
    assert.ok(shown.length <= clampLimit(limit), `${shown.length} hits with limit ${limit}`);
    assert.equal(shown.length > 0, count > 0);
    this.checkMarkers(branch, shown);
    const [top] = shown;

    if (top === undefined) {
      this.hit("no match");
    } else {
      this.checkTop(branch, query, output, top);
    }
  }

  read(tc: TestCase): void {
    const branch = this.branch();
    const id = tc.draw(sampledFrom([...this.ids(), "missing"]), "id");
    const before = tc.draw(sampledFrom(NEIGHBOURS), "before");
    const after = tc.draw(sampledFrom(NEIGHBOURS), "after");
    const output = readHistoryOutput(branch, { id, before, after }).text;
    tc.note(output.slice(0, 600));
    assert.equal(output, readHistoryOutput(structuredClone(branch), { id, before, after }).text);
    this.reached();
    const at = branch.findIndex((entry) => entry.id === id);

    if (at < 0) {
      assert.equal(output, `No entry with id ${id} on this branch.`);
      this.hit("read of a missing id");
      return;
    }

    const wanted = at - clampNeighbours(before, 0);
    const from = Math.max(0, wanted);
    const to = Math.min(branch.length - 1, at + clampNeighbours(after, 2));
    const expected = branch
      .slice(from, to + 1)
      .flatMap((entry) => naiveParts(entry).map(() => entry.id));
    this.checkRead(branch, output, expected);

    if (wanted < 0) {
      this.hit("read window clipped at branch start");
    }
  }

  checkRead(
    branch: ReadonlyArray<SessionEntry>,
    output: string,
    expected: ReadonlyArray<string>,
  ): void {
    const shown = headers(output);
    const truncated = output.includes("…[truncated at");
    const ids = shown.map((header) => header.id);

    if (truncated) {
      assert.deepEqual(ids, expected.slice(0, ids.length));
      this.checkMarkers(branch, shown.slice(0, -1));
      this.hit("read truncated");
    } else {
      assert.deepEqual(ids, expected);
      this.checkMarkers(branch, shown);
    }
  }
}

const machine: stateful.StateMachine<Driver> = {
  rules: {
    appendUser: (tc, driver) => {
      user(driver.session, drawText(tc, "user text"));
      driver.noteAppend();
    },
    appendAssistant: (tc, driver) => {
      assistant(driver.session, drawText(tc, "assistant text"));
      driver.noteAppend();
    },
    appendCall: (tc, driver) => {
      driver.calls += 1;
      const id = `call-${driver.calls}`;
      assistant(driver.session, "", [
        { id, name: "bash", arguments: { command: drawText(tc, "command") } },
      ]);
      toolResult(driver.session, id, "bash", drawText(tc, "output"), tc.draw(booleans(), "error"));
      driver.noteAppend();
    },
    compact: (tc, driver) => {
      const kept = tc.draw(sampledFrom([...driver.ids(), "missing"]), "first kept");
      driver.session.appendCompaction(drawText(tc, "summary"), kept, 100);
      driver.noteAppend();
    },
    branchBack: (tc, driver) => {
      const target = tc.draw(sampledFrom(driver.ids()), "branch to");

      if (tc.draw(booleans(), "with summary")) {
        driver.session.branchWithSummary(target, drawText(tc, "branch summary"));
      } else {
        driver.session.branch(target);
      }

      driver.branched ||= driver.indexed;
    },
    warmPartially: (tc, driver) => {
      let budget = tc.draw(integers({ minValue: 0, maxValue: 3 }), "warm entries");
      const done = warmIndex(driver.branch(), () => {
        budget -= 1;
        return budget >= 0;
      });
      driver.partial ||= !done;
    },
    search: (tc, driver) => {
      driver.search(tc);
    },
    read: (tc, driver) => {
      driver.read(tc);
    },
  },
};

function regexRanking(tc: TestCase) {
  const session = newSession();
  const pattern = tc.draw(sampledFrom(["(?=.)", "(?=🚀)", "(?=a)", "(?:)"]));
  const regex = new RegExp(pattern, "gu");
  const bodies = tc.draw(arrays(unicodeText({ alphabet: "a🚀界" }), { minSize: 1, maxSize: 6 }));
  const ranked = bodies.flatMap((body, index) => {
    const message = `${body}:${index}`;
    user(session, message);
    const count = [...message.matchAll(regex)].length;

    return count === 0 ? [] : [{ index, score: 1 + Math.log(Math.min(count, 20)) }];
  });
  const branch = session.getBranch();
  let budget = tc.draw(integers({ minValue: 0, maxValue: branch.length }));
  warmIndex(branch, () => budget-- > 0);
  const { data } = searchHistoryOutput(branch, { query: regex.toString() });

  assert.equal(data.total, ranked.length);
  assert.deepEqual(
    data.hits.map(({ id, score }) => ({
      index: branch.findIndex((entry) => entry.id === id),
      score,
    })),
    ranked.toSorted((a, b) => b.score - a.score || b.index - a.index),
  );
}

function searchInvocation(tc: TestCase) {
  const session = newSession();
  const query = tc.draw(sampledFrom(["needle", '"needle"', "/needle/i"]));
  const depth = tc.draw(integers({ minValue: 0, maxValue: 3 }));
  const id = tc.draw(unicodeText());
  const nested = id + "/1".repeat(depth);
  const name = depth === 0 ? "search_history" : "codemode";
  const call = { name, arguments: { query } };
  const earlier = tc.draw(booleans());
  const expected = [];

  if (earlier) {
    const previous = tc.draw(sampledFrom([id, nested, `other-${id}`]));
    expected.push(assistant(session, "", [{ id: previous, ...call }]));
    toolResult(session, previous, name, "No matches.");
  }
  session.appendCompaction("Summary", null, 100);
  if (tc.draw(booleans())) {
    warmIndex(session.getBranch(), () => true);
  }

  const current = assistant(session, "", [{ id, ...call }]);
  const branch = session.getBranch();
  const { data, text } = searchHistoryOutput(branch, { query, limit: 1 }, nested);
  assert.equal(data.total, expected.length);
  assert.deepEqual(
    data.hits.map((hit) => hit.id),
    expected,
  );
  assert.ok(!text.includes(`[${current}]`));
  assert.equal(searchHistoryOutput(branch, { query }).data.total, expected.length + 1);
}

describe("history index properties", () => {
  test("direct and nested searches exclude their own call without hiding identical earlier searches", () => {
    assertHegel(propertySettings(), searchInvocation);
  });

  test("Unicode zero-width regex scores and ordering agree with matchAll", () => {
    assertHegel(propertySettings(), regexRanking);
  });

  test(
    "search and read agree with a fresh index and a naive scan across appends, compactions, branch switches and partial warm-ups",
    async () => {
      const hits = await reachRun(propertySettings(), LABELS, (tc, hit) => {
        stateful.run(tc, machine, new Driver(hit), { stepCount: STEPS });
      });

      expect(hits.size).toBe(LABELS.length);
    },
    propertyTimeout(30_000),
  );
});
