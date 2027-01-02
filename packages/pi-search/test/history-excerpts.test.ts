import { describe, expect, test } from "vitest";
import { defined, heading, session } from "./history-fixture.ts";
import { historyTools } from "./registered-fixture.ts";

function spread(marks: ReadonlyArray<readonly [number, string]>) {
  let text = "";
  for (const [offset, word] of marks) {
    text += ".".repeat(offset - text.length) + word;
  }
  return text.padEnd(4500, ".");
}

function excerptEdges(start: number, length: number, body: string) {
  return `${start > 0 ? "…" : ""}${body}${start + 1600 < length ? "…" : ""}`;
}

describe("model-facing search excerpts", () => {
  test.each([
    {
      name: "a later window with fewer distinct terms does not replace the best one",
      marks: [
        [1, "moon"],
        [900, "moonBLUE"],
        [1000, "moon"],
        [1600, "BLUE"],
        [2161, "star"],
      ],
      query: '"blue moon" "star sky"',
      start: 344,
    },
    {
      name: "a keyword at the opening edge counts toward coverage",
      marks: [
        [1041, "moon"],
        [1601, "blue"],
        [2001, "Blueblue"],
      ],
      query: "blue moon",
      start: 1041,
    },
    {
      name: "a regex match just outside the window does not count and distinct lowercase forms do",
      marks: [
        [1, "blue moon"],
        [561, "ς"],
        [1600, "σ"],
      ],
      query: "/σ|ς|moon/i",
      start: 1,
    },
    {
      name: "a phrase near the end shifts the window to the end of the message",
      marks: [
        [1041, "star"],
        [1601, "moon"],
        [2500, "moon"],
        [4000, "blue moon"],
      ],
      query: '"blue moon" "star sky"',
      start: 2900,
    },
    {
      name: "two different exact phrases in one window both count toward coverage",
      marks: [
        [561, "blue moon"],
        [1040, "moon"],
        [1599, "Blue"],
        [2000, "star sky"],
        [2159, "blueς"],
        [4000, "blue moon"],
      ],
      query: '"blue moon" "star sky"',
      start: 480,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    marks: ReadonlyArray<readonly [number, string]>;
    query: string;
    start: number;
  }>)("$name", async ({ marks, query, start }) => {
    const body = spread(marks);
    const { manager } = session(body);
    const { data } = await historyTools(manager).search({ query });
    const expected = body.slice(start, start + 1600);
    expect(data.hits.map(({ excerpt }) => excerpt)).toStrictEqual([
      excerptEdges(start, body.length, expected),
    ]);
  });

  test("text excerpts consider the first twelve occurrences, including position zero", async () => {
    const body = spread([
      ...Array.from({ length: 12 }, (_, i) => [i * 10, "blue"] as const),
      [1600, "moon"],
      [2000, "blue"],
      [4250, "star"],
    ]);
    const { manager } = session(body);
    const { data } = await historyTools(manager).search({ query: "blue moon star" });
    expect(data.hits.map(({ excerpt }) => excerpt)).toStrictEqual([`${body.slice(0, 1600)}…`]);
  });

  test("regex excerpts ignore clusters beyond the first twenty matches", async () => {
    const body = spread([
      ...Array.from({ length: 20 }, (_, i) => [i * 10, "blue"] as const),
      [2000, "blue moon"],
    ]);
    const { manager } = session(body);
    const { data } = await historyTools(manager).search({ query: "/blue|moon/" });
    expect(data.hits.map(({ excerpt }) => excerpt)).toStrictEqual([`${body.slice(0, 1600)}…`]);
  });

  test.each([1599, 1600])(
    "whitespace-flattened text of %i characters needs no excerpt cut",
    async (size) => {
      const tail = "z".repeat(size - "needle ".length);
      const { manager } = session(`needle${" \n".repeat(25)}${tail}`);
      const { data } = await historyTools(manager).search({ query: "needle" });
      expect(data.hits.map(({ excerpt }) => excerpt)).toStrictEqual([`needle ${tail}`]);
    },
  );

  test("a BMP noncharacter next to the cut is not half of a surrogate pair", async () => {
    const prefix = `${"a".repeat(1599)}\uffff`;
    const { manager } = session(`${prefix} tail`);
    const { data } = await historyTools(manager).search({ query: "/a/" });
    expect(data.hits.map(({ excerpt }) => excerpt)).toStrictEqual([`${prefix}…`]);
  });

  test.each([119, 120])(
    "later excerpts stop when only %i characters of the body budget remain",
    async (remaining) => {
      const budgets = [1600, 700, 500, 260, 260, 260, 260, 260, 260];
      const { manager } = session();
      const entries = Array.from({ length: 11 }, (_, i) => ({
        type: "message" as const,
        id: String(i).padStart(8, "0"),
        parentId: null,
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user" as const, content: "", timestamp: 0 },
      }));
      const header = heading(defined(entries[0]).id, defined(entries[0]).timestamp).length + 3;
      const firstNine = budgets.reduce((sum, size) => sum + size + header + 1, 0);
      const tenth = 5000 - remaining - firstNine - header;
      for (const [rank, entry] of entries.toReversed().entries()) {
        const tag = `needle ${entry.id} `;
        entry.message.content = tag.padEnd(tenthBodySize(rank, tenth), "x");
      }
      for (const entry of entries) {
        manager.appendMessage(entry.message);
      }
      const { data } = await historyTools(manager).search({ query: "/^needle/", limit: 20 });
      expect(data.total).toBe(11);
      expect(data.hits.map(({ excerpt }) => excerpt.length)).toStrictEqual([
        ...budgets.map((size) => size + 1),
        tenth,
        ...floorExcerpt(remaining),
      ]);
    },
  );
});

function tenthBodySize(rank: number, tenth: number) {
  return rank === 9 ? tenth : 1700;
}

function floorExcerpt(remaining: number) {
  return remaining === 120 ? [121] : [];
}
