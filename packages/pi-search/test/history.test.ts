import { describe, expect, test } from "vitest";
import { readHistoryOutput, searchHistoryOutput, warmIndex } from "../history.ts";
import { assistant, idAt, newSession, toolResult, user } from "./session.ts";

function nestedSearch(earlier: boolean) {
  const session = newSession();
  const query = "needle";
  const script = { name: "codemode", arguments: { code: query } };
  if (earlier) {
    assistant(session, "", [{ id: "/1", ...script }]);
    toolResult(session, "/1", "codemode", "No matches.");
  }
  session.appendCompaction("Summary", null, 100);
  const current = assistant(session, "", [{ id: "", ...script }]);
  const { data } = searchHistoryOutput(session.getBranch(), { query }, "/1");
  return { current, data };
}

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
  test("a warm-up with no budget leaves the rest of the branch unread", () => {
    const branch = compactedSession().getBranch();
    const last = branch.at(-1);
    let reachedLast = false;
    Object.defineProperty(branch, branch.length - 1, {
      get() {
        reachedLast = true;
        return last;
      },
    });

    expect(warmIndex(branch, () => false)).toBe(false);
    expect(reachedLast).toBe(false);
    let remaining = branch.length - 1;
    expect(warmIndex(branch, () => remaining-- > 0)).toBe(false);
    expect(warmIndex(branch, () => true)).toBe(true);
    expect(reachedLast).toBe(true);
  });

  test.each([false, true])(
    "a nested search skips the executing script (earlier ID reused: %s)",
    (earlier) => {
      const { current, data } = nestedSearch(earlier);
      expect(data.total).toBe(Number(earlier));
      expect(data.hits.map(({ id }) => id)).not.toContain(current);
    },
  );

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
    { query: "zebra", expected: 'No matches for "zebra". Try other keywords.' },
  ])("answers $query plainly", ({ query, expected }) => {
    expect(searchHistoryOutput(compactedSession().getBranch(), { query }).text).toBe(expected);
  });

  test("earlier instructions rank by distinct keywords then branch order before applying the limit", () => {
    const session = newSession();
    user(session, "Keep build logs for seven days.");
    const correction = user(session, "Actually, delete the logs from each build after two days.");
    user(session, "The build should use the build cache.");
    assistant(session, "Keep build logs forever.");
    const kept = user(session, "Recent build logs look good.");
    session.appendCompaction("Discussed build logs", kept, 100);
    user(session, "What did I say about build logs?");

    const { data } = searchHistoryOutput(session.getBranch(), {
      query: "build logs build",
      limit: 1,
      priorUserOnly: true,
    });
    expect(data).toMatchObject({
      total: 3,
      hits: [{ id: correction, score: 2, source: "user", beforeCompaction: true }],
    });
  });

  test.each(['"a/b/c"', "a/b/c", String.raw`/a\/b\/c/u`])(
    "prior user search respects the compaction boundary and scores %s",
    (query) => {
      const session = newSession();
      const original = user(session, "Use a/b/c");
      const params = { query, priorUserOnly: true };
      expect(searchHistoryOutput(session.getBranch(), params).data.total).toBe(0);
      session.appendCompaction("a/b/c", null, 100);
      const { data } = searchHistoryOutput(session.getBranch(), params);
      expect(data.hits.map((hit) => hit.id)).toStrictEqual([original]);
      expect(data.hits[0]?.score).toBeGreaterThan(0);
    },
  );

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
    const session = newSession();
    const ids = Array.from({ length: 14 }, (_, n) => user(session, `note ${n}`));
    const read = (at: number, before: number) =>
      readHistoryOutput(session.getBranch(), {
        id: idAt(session, at),
        before,
        after: 0,
      }).data.parts.map(({ id }) => id);

    expect(read(2, 99)).toStrictEqual(ids.slice(0, 3));
    expect(read(12, 99)).toStrictEqual(ids.slice(2, 13));
    expect(read(12, Number.NaN)).toStrictEqual(ids.slice(12, 13));
    expect(read(12, Number.POSITIVE_INFINITY)).toStrictEqual(ids.slice(12, 13));
  });

  test("shows the text of earlier neighbours, and none for a non-finite count", () => {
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

  test.each([true, 1])("never returns a shell run kept out of context with %j", (excluded) => {
    const session = newSession();
    const before = user(session, "start");
    const shell = (command: string, excludeFromContext: boolean | number) => {
      const message = {
        role: "bashExecution" as const,
        command,
        output: `${command} output`,
        exitCode: 0,
        cancelled: false,
        truncated: false,
        excludeFromContext: false,
        timestamp: 0,
      };
      return session.appendMessage(Object.assign(message, { excludeFromContext }));
    };
    const hidden = shell("private-canary", excluded);
    shell("shared-canary", false);
    const branch = session.getBranch();

    expect(searchHistoryOutput(branch, { query: "canary" }).data.total).toBe(1);
    expect(searchHistoryOutput(branch, { query: "/private/" }).data.total).toBe(0);
    expect(readHistoryOutput(branch, { id: hidden, after: 0 }).text).not.toContain("private");
    const around = readHistoryOutput(branch, { id: before, after: 2 }).text;
    expect(around).toContain("shared-canary output");
    expect(around).not.toContain("private");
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

describe("history Unicode clipping", () => {
  test.each([
    { edge: "end", body: `${"a".repeat(1599)}🚀`, query: "/a/", expected: `${"a".repeat(1599)}…` },
    {
      edge: "start",
      body: `🚀${"a".repeat(559)}needle${"a".repeat(1600)}`,
      query: "needle",
      expected: `…${"a".repeat(559)}needle${"a".repeat(1034)}…`,
    },
  ])("omits a rocket split at the $edge of an excerpt", ({ body, query, expected }) => {
    const session = newSession();
    user(session, body);
    const output = searchHistoryOutput(session.getBranch(), { query });

    expect(output.data.hits[0]?.excerpt).toBe(expected);
    expect(output.text.split("\n").at(-1)).toBe(`  ${expected}`);
  });

  test.each([
    {
      side: "result",
      value: "needle",
      result: `${"a".repeat(239)}🚀`,
      preview: `  → result: ${"a".repeat(239)}`,
    },
    {
      side: "call",
      value: `${"a".repeat(133)}🚀`,
      result: "needle",
      preview: `  ← call example: {"value":"${"a".repeat(133)}`,
    },
  ])("omits a rocket split at the end of a linked $side preview", ({ value, result, preview }) => {
    const session = newSession();
    assistant(session, "", [{ id: "pair", name: "example", arguments: { value } }]);
    toolResult(session, "pair", "example", result);
    const output = searchHistoryOutput(session.getBranch(), { query: "needle" });

    expect(output.text.split("\n").at(-1)).toBe(preview);
  });

  test("omits a rocket split by the read part budget and counts both units as cut", () => {
    const session = newSession();
    const prefix = "a".repeat(2999);
    const id = user(session, `${prefix}🚀`);
    const output = readHistoryOutput(session.getBranch(), { id });

    expect(output.data.parts[0]).toMatchObject({ text: prefix, truncated: true });
    expect(output.text.split("\n").at(-1)).toBe(`${prefix} …[2 chars cut]`);
  });

  test("omits a rocket split by the total read budget without changing intact parts", () => {
    const session = newSession();
    const first = "a".repeat(3000);
    const second = "b".repeat(3000);
    const third = "🚀".repeat(1499);
    const id = user(session, first);
    user(session, second);
    user(session, third);
    const output = readHistoryOutput(session.getBranch(), { id, after: 2 });

    expect(output.data.parts.map(({ text, truncated }) => [text, truncated])).toStrictEqual([
      [first, false],
      [second, false],
      [third, false],
    ]);
    expect(output.data.truncated).toBe(true);
    const [retained = "", notice] = output.text.split("\n…[");
    expect(retained.slice(-2)).toBe("🚀");
    expect(retained).toHaveLength(8999);
    expect(notice).toBe("truncated at 9000 characters]");
  });

  test.each([
    { length: 9000, truncated: false },
    { length: 9001, truncated: true },
  ])("a read of $length characters has truncated=$truncated", ({ length, truncated }) => {
    const session = newSession();
    const id = user(session, "a".repeat(3000));
    user(session, "b".repeat(3000));
    user(session, "c");
    const spare = length - readHistoryOutput(session.getBranch(), { id, after: 2 }).text.length;
    const padded = newSession();
    const first = user(padded, "a".repeat(3000));
    user(padded, "b".repeat(3000));
    user(padded, "c".repeat(1 + spare));
    const output = readHistoryOutput(padded.getBranch(), { id: first, after: 2 });

    expect(output.data.truncated).toBe(truncated);
    expect(output.text.includes("truncated at 9000 characters")).toBe(truncated);
    expect(output.text.split("\n…[")[0]).toHaveLength(9000);
  });
});

describe("history zero-width regex matches", () => {
  test.each(["u", "v"])(
    "counts a rocket once with the %s flag and ranks the newer tie first",
    (flag) => {
      const session = newSession();
      const older = user(session, "🚀a");
      const newer = user(session, "ba");
      const { data } = searchHistoryOutput(session.getBranch(), { query: `/(?=.)/${flag}` });

      expect(data.hits.map(({ id, score }) => [id, score])).toStrictEqual([
        [newer, 1 + Math.log(2)],
        [older, 1 + Math.log(2)],
      ]);
    },
  );

  test("counts code units without a Unicode flag and caps scores at 20 matches", () => {
    const session = newSession();
    const older = user(session, "🚀a");
    const newer = user(session, "x".repeat(21));
    const { data } = searchHistoryOutput(session.getBranch(), { query: "/(?=.)/" });

    expect(data.hits.map(({ id, score }) => [id, score])).toStrictEqual([
      [newer, 1 + Math.log(20)],
      [older, 1 + Math.log(3)],
    ]);
  });

  test("keeps later excerpt marks after an early zero-width Unicode match", () => {
    const session = newSession();
    user(session, `🚀${"a".repeat(2000)}needlehook${"b".repeat(1200)}`);
    const { data } = searchHistoryOutput(session.getBranch(), { query: "/(?=🚀)|needle|hook/u" });

    expect(data.hits[0]?.excerpt).toBe(`…${"a".repeat(560)}needlehook${"b".repeat(1030)}…`);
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
