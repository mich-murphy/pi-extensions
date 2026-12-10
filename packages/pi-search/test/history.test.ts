import { describe, expect, test } from "vitest";
import { readHistory, searchHistory, warmIndex } from "../history.ts";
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
    const result = searchHistory(compactedSession().getBranch(), {
      query: '"/var/lib/pi/ledger.jsonl"',
    });

    const [top] = result.split("\n\n").slice(1);

    expect(top).toMatch(/^\[\w+\] user .* · before compaction\n/u);
    expect(top).toContain("/var/lib/pi/ledger.jsonl");
  });

  test("ranks the part with more query terms first and links calls to results", () => {
    const result = searchHistory(compactedSession().getBranch(), {
      query: "appendEvent TypeError",
    });
    const [first] = result.split("\n\n").slice(1);

    expect(first).toContain("tool_result:bash (error)");
    expect(first).toContain("← call bash:");
    expect(result).toContain("→ result (error): src/ledger.ts:12");
  });

  test("leaves entries after the kept boundary unmarked", () => {
    const result = searchHistory(compactedSession().getBranch(), { query: "tidy" });

    expect(result).toContain("Now tidy the tests.");
    expect(result).not.toContain("before compaction\n  Now tidy");
  });

  test("accepts a regular expression and reports an invalid one", () => {
    const branch = compactedSession().getBranch();

    expect(searchHistory(branch, { query: String.raw`/ledger\.\w+/i` })).toContain("ledger.jsonl");
    expect(searchHistory(branch, { query: "/(/" })).toMatch(/^Invalid regex: /u);
  });

  test.each([
    { query: "  ", expected: "Empty query." },
    { query: "zebra", expected: 'No matches for "zebra". Try other keywords or an exact string.' },
  ])("answers $query plainly", ({ query, expected }) => {
    expect(searchHistory(compactedSession().getBranch(), { query })).toBe(expected);
  });

  test("caps the number of hits at the limit", () => {
    const session = newSession();

    for (let n = 0; n < 8; n += 1) {
      user(session, `release note ${n}`);
    }

    expect(searchHistory(session.getBranch(), { query: "release", limit: 2 })).toMatch(
      /^8 matching parts; top 2 by relevance:/u,
    );
  });

  test("sees entries appended after an earlier search", () => {
    const session = compactedSession();
    searchHistory(session.getBranch(), { query: "ledger" });
    user(session, "The gateway port is 24543.");

    expect(searchHistory(session.getBranch(), { query: "24543" })).toContain(
      "The gateway port is 24543.",
    );
  });

  test("rebuilds the index when navigation leaves the indexed branch", () => {
    const session = newSession();
    const root = user(session, "start");
    user(session, "only on the old branch: walrus");
    searchHistory(session.getBranch(), { query: "walrus" });
    session.branch(root);
    user(session, "only on the new branch: otter");

    expect(searchHistory(session.getBranch(), { query: "walrus" })).toMatch(/^No matches/u);
    expect(searchHistory(session.getBranch(), { query: "otter" })).toContain("otter");
  });

  test("returns no index for an empty branch", () => {
    expect(searchHistory([], { query: "anything" })).toMatch(/^No matches/u);
  });
});

describe("warmIndex", () => {
  test("stops when told to and finishes on a later call", () => {
    const session = compactedSession();
    let budget = 2;

    expect(warmIndex(session.getBranch(), () => (budget -= 1) >= 0)).toBe(false);
    expect(warmIndex(session.getBranch(), () => true)).toBe(true);
    expect(searchHistory(session.getBranch(), { query: "tidy" })).toContain("tidy");
  });
});

describe("readHistory", () => {
  test("reads the entry and two after it by default", () => {
    const session = compactedSession();
    const result = readHistory(session.getBranch(), { id: idAt(session, 0) });

    expect(result).toContain("/var/lib/pi/ledger.jsonl");
    expect(result).toContain("rg appendEvent src");
    expect(result).toContain("appendEvent throws TypeError");
    expect(result).not.toContain("Now tidy the tests.");
  });

  test("clamps neighbours and ignores non-finite counts", () => {
    const session = compactedSession();
    const id = idAt(session, 2);

    expect(readHistory(session.getBranch(), { id, before: 99, after: 0 })).toContain(
      "/var/lib/pi/ledger.jsonl",
    );
    expect(readHistory(session.getBranch(), { id, before: Number.NaN, after: 0 })).not.toContain(
      "/var/lib/pi/ledger.jsonl",
    );
  });

  test("cuts long parts and long reads", () => {
    const session = newSession();
    const id = user(session, "a".repeat(3500));

    for (let n = 0; n < 4; n += 1) {
      user(session, "b".repeat(3500));
    }

    const result = readHistory(session.getBranch(), { id, after: 4 });

    expect(result).toContain("…[500 chars cut]");
    expect(result).toMatch(/…\[truncated at 9000 characters\]$/u);
  });

  test("reports an unknown id", () => {
    expect(readHistory(compactedSession().getBranch(), { id: "missing" })).toBe(
      "No entry with id missing on this branch.",
    );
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

    expect(searchHistory(branch, { query: "heron" })).toContain("user_bash");
    expect(searchHistory(branch, { query: "kestrel" })).toContain("custom");
    expect(searchHistory(branch, { query: "osprey" })).toContain("summary");
  });

  test("matches a phrase with no word characters", () => {
    const session = newSession();
    user(session, "arrow --> here");
    user(session, "plain text");

    expect(searchHistory(session.getBranch(), { query: '"-->"' })).toMatch(
      /^1 matching parts;[\s\S]*arrow --> here/u,
    );
  });

  test("centres long excerpts on the match for text and regex queries", () => {
    const session = newSession();
    user(session, `${"a ".repeat(2000)}the needle-9 sits here${" b".repeat(2000)}`);
    const branch = session.getBranch();

    for (const query of ["needle", String.raw`/needle-\d/`]) {
      const result = searchHistory(branch, { query });
      expect(result).toMatch(/\n {2}….*needle-9 sits here.*…$/u);
    }
  });

  test("steps past empty regex matches", () => {
    const session = newSession();
    user(session, "x".repeat(2000));

    expect(searchHistory(session.getBranch(), { query: "/y*/" })).toMatch(/^1 matching parts/u);
  });
});

describe("searchHistory case folding", () => {
  test("centres the excerpt on a match after characters whose lower case is longer", () => {
    const session = newSession();
    user(session, `${"İ".repeat(3000)} the needle-77 is here ${"z ".repeat(2000)}`);

    expect(searchHistory(session.getBranch(), { query: "needle" })).toContain("needle-77");
  });

  test("still matches İ through its own lower case", () => {
    const session = newSession();
    user(session, "İstanbul office");

    expect(searchHistory(session.getBranch(), { query: "office" })).toContain("İstanbul office");
  });
});

describe("searchHistory separator characters", () => {
  test("a phrase starting with U+0000 matches only parts that contain it", () => {
    const session = newSession();
    user(session, "plain text");
    user(session, "nul \u0000 here");

    expect(searchHistory(session.getBranch(), { query: '"\u0000"' })).toMatch(
      /^1 matching parts;/u,
    );
    expect(searchHistory(session.getBranch(), { query: '"\u0000 h"' })).toMatch(
      /^1 matching parts;/u,
    );
  });
});
