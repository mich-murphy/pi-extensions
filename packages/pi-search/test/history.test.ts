import { describe, expect, test } from "vitest";
import { readHistoryOutput, searchHistoryOutput } from "../history.ts";
import { assistant, idAt, newSession, toolResult, user } from "./session.ts";

function compactedSession() {
  const session = newSession();
  user(session, "Use the ledger at /var/lib/pi/ledger.jsonl for every write.");
  assistant(session, "Checking the writer.", [
    { id: "call-1", name: "bash", arguments: { command: "rg appendEvent src" } },
  ]);
  toolResult(session, "call-1", "bash", "src/ledger.ts:12 appendEvent throws TypeError", true);
  const kept = user(session, "Now tidy the tests.");
  assistant(session, "Tidying the tests.");
  session.appendCompaction("Worked on the ledger writer.", kept, 1000);
  user(session, "What path did I give for the ledger?");

  return session;
}

describe("searchHistory", () => {
  test("finds a detail the summary dropped and marks it as before compaction", () => {
    const result = searchHistoryOutput(compactedSession().getBranch(), {
      query: '"/var/lib/pi/ledger.jsonl"',
    }).text;

    const [top] = result.split("\n\n").slice(1);

    expect(top).toMatch(/^\[\w+\] user .* · before compaction\n/u);
    expect(top).toContain("/var/lib/pi/ledger.jsonl");
  });

  test("ranks the part with more query terms first and links calls to results", () => {
    const result = searchHistoryOutput(compactedSession().getBranch(), {
      query: "appendEvent TypeError",
    }).text;
    const [first] = result.split("\n\n").slice(1);

    expect(first).toContain("tool_result:bash (error)");
    expect(first).toContain("← call bash:");
    expect(result).toContain("→ result (error): src/ledger.ts:12");
  });

  test.each([
    { query: "  ", expected: "Empty query." },
    { query: "zebra", expected: 'No matches for "zebra". Try other keywords or an exact string.' },
  ])("answers $query plainly", ({ query, expected }) => {
    expect(searchHistoryOutput(compactedSession().getBranch(), { query }).text).toBe(expected);
  });

  test("caps the number of hits at the limit", () => {
    const session = newSession();

    for (let n = 0; n < 8; n += 1) {
      user(session, `release note ${n}`);
    }

    expect(searchHistoryOutput(session.getBranch(), { query: "release", limit: 2 }).text).toMatch(
      /^8 matching parts; top 2 by relevance:/u,
    );
  });

  test("returns no index for an empty branch", () => {
    expect(searchHistoryOutput([], { query: "anything" }).text).toMatch(/^No matches/u);
  });
});

describe("readHistory", () => {
  test("clamps neighbours and ignores non-finite counts", () => {
    const session = compactedSession();
    const id = idAt(session, 2);

    expect(readHistoryOutput(session.getBranch(), { id, before: 99, after: 0 }).text).toContain(
      "/var/lib/pi/ledger.jsonl",
    );
    expect(
      readHistoryOutput(session.getBranch(), { id, before: Number.NaN, after: 0 }).text,
    ).not.toContain("/var/lib/pi/ledger.jsonl");
  });

  test("cuts long parts and long reads", () => {
    const session = newSession();
    const id = user(session, "a".repeat(3500));

    for (let n = 0; n < 4; n += 1) {
      user(session, "b".repeat(3500));
    }

    const result = readHistoryOutput(session.getBranch(), { id, after: 4 }).text;

    expect(result).toContain("…[500 chars cut]");
    expect(result).toMatch(/…\[truncated at 9000 characters\]$/u);
  });
});

describe("searchHistory sources", () => {
  test("indexes shell runs, extension messages and branch summaries", () => {
    const session = newSession();
    const root = user(session, "start");
    session.branchWithSummary(root, "The abandoned branch tried the osprey cache.");
    session.appendMessage({
      role: "bashExecution",
      command: "ls /opt/heron",
      output: "heron.toml",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 0,
    });
    session.appendCustomMessageEntry("note", "kestrel reminder", false);
    const branch = session.getBranch();

    expect(searchHistoryOutput(branch, { query: "heron" }).text).toContain("user_bash");
    expect(searchHistoryOutput(branch, { query: "kestrel" }).text).toContain("custom");
    expect(searchHistoryOutput(branch, { query: "osprey" }).text).toContain("summary");
  });

  test("matches a phrase with no word characters", () => {
    const session = newSession();
    user(session, "arrow --> here");
    user(session, "plain text");

    expect(searchHistoryOutput(session.getBranch(), { query: '"-->"' }).text).toMatch(
      /^1 matching parts;[\s\S]*arrow --> here/u,
    );
  });

  test("centres long excerpts on the match for text and regex queries", () => {
    const session = newSession();
    user(session, `${"a ".repeat(2000)}the needle-9 sits here${" b".repeat(2000)}`);
    const branch = session.getBranch();

    for (const query of ["needle", String.raw`/needle-\d/`]) {
      const result = searchHistoryOutput(branch, { query }).text;
      expect(result).toMatch(/\n {2}….*needle-9 sits here.*…$/u);
    }
  });
});

describe("searchHistory separator characters", () => {
  test("a phrase starting with U+0000 matches only parts that contain it", () => {
    const session = newSession();
    user(session, "plain text");
    user(session, "nul \u0000 here");

    expect(searchHistoryOutput(session.getBranch(), { query: '"\u0000"' }).text).toMatch(
      /^1 matching parts;/u,
    );
    expect(searchHistoryOutput(session.getBranch(), { query: '"\u0000 h"' }).text).toMatch(
      /^1 matching parts;/u,
    );
  });
});
