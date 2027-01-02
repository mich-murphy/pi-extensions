import { describe, expect, test } from "vitest";
import { defined, session } from "./history-fixture.ts";
import { historyTools } from "./registered-fixture.ts";

function rankingSession(texts: ReadonlyArray<string>, priorUserOnly?: boolean) {
  const fixture = session(...texts);
  if (priorUserOnly === true) {
    const kept = fixture.manager.appendMessage({ role: "user", content: "retained", timestamp: 0 });
    fixture.manager.appendCompaction("compacted exchange", kept, 100);
  }
  return fixture;
}

describe("model-facing search order", () => {
  test.each([
    {
      name: "a repeated keyword outranks a single occurrence",
      texts: ["blue", "blue blue"],
      query: "blue",
      order: [1, 0],
    },
    {
      name: "exact unquoted phrase breaks a keyword tie",
      texts: ["blue moon", "moon blue"],
      query: "blue moon",
      order: [0, 1],
    },
    {
      name: "a partially quoted multiword query still favors the whole phrase",
      texts: ["blue moon", "moon blue"],
      query: '"blue" moon',
      order: [0, 1],
    },
    {
      name: "general search favors a shorter hit over the newer equally frequent alternative",
      texts: ["blue", "amber"],
      query: "amber blue",
      order: [0, 1],
    },
    {
      name: "relevance balances rare alternatives, exact phrases, length and coverage",
      texts: [
        "x filler x a filler ash a",
        "ash moonamber filler filler amber blue-moon x",
        "blueblue a filler blue-moon ash",
        "blue-moon",
      ],
      query: 'amber blue moon "x a"',
      order: [1, 0, 3, 2],
      priorUserOnly: true,
    },
    {
      name: "an exact symbolic phrase can outrank a partial keyword match",
      texts: ["blue-moon", "ash --", "-- moonamber filler amber"],
      query: 'blue blue star "--"',
      order: [2, 1, 0],
    },
    {
      name: "concatenated vocabulary words are not a hit for a different word",
      texts: ["fa llow blue", "fallow"],
      query: "blue fallow",
      order: [1, 0],
    },
    {
      name: "the first vocabulary word is not credited with a later word's matches",
      texts: ["blue", "fallow"],
      query: "blue fallow",
      order: [1, 0],
      priorUserOnly: true,
    },
    {
      name: "words next to closing quotes are independent keyword alternatives",
      texts: ["blue", "amber"],
      query: '"amber moon"blue',
      order: [0, 1],
      priorUserOnly: true,
    },
    {
      name: "punctuation at the end does not opt into keyword-count ranking",
      texts: ["blue", "blue updated old status"],
      query: "blue ?",
      order: [0, 1],
      priorUserOnly: true,
    },
    {
      name: "punctuation at the beginning does not opt into keyword-count ranking",
      texts: ["blue", "blue updated old status"],
      query: "? blue",
      order: [0, 1],
      priorUserOnly: true,
    },
    {
      name: "two-character terms match but two-character bare symbols do not",
      texts: ["xx", "-- zz"],
      query: "xx --",
      order: [0],
    },
    {
      name: "a quoted term keeps surrounding short symbols separate",
      texts: ["----", "xx"],
      query: '--"xx"--',
      order: [1],
    },
    {
      name: "punctuation-only messages do not supply keywords",
      texts: ["----", "fallow"],
      query: "blue fallow",
      order: [1],
    },
    {
      name: "Greek final and medial sigma are not interchangeable",
      texts: ["ΟΔΟΣ", "οδοσ"],
      query: "οσ",
      order: [1],
    },
    {
      name: "spaces outside a regex literal are ignored",
      texts: ["needle", "Needle"],
      query: " /Needle/ ",
      order: [1],
    },
    {
      name: "trailing punctuation prevents regex interpretation",
      texts: ["x", "/x/i!"],
      query: "/x/i!",
      order: [1],
    },
  ])("$name", async ({ texts, query, order, priorUserOnly }) => {
    const { manager, ids } = rankingSession(texts, priorUserOnly);
    const { data } = await historyTools(manager).search({ query, priorUserOnly });
    expect(data.total).toBe(order.length);
    expect(data.hits.map(({ id, excerpt }) => [id, excerpt])).toStrictEqual(
      order.map((i) => [ids[i], texts[i]]),
    );
  });

  test("quoting the entire query applies its phrase boost once", async () => {
    const colors =
      "red orange yellow green blue violet white black indigo amber gray teal cyan mauve beige gold tan";
    const exact = `${colors} ${".".repeat(500)}`;
    const reversed = colors.split(" ").toReversed().join(" ");
    const moreKeywordHits = `${reversed} ${reversed}`;
    const { manager, ids } = session(exact, moreKeywordHits);
    const { data } = await historyTools(manager).search({ query: `"${colors}"` });
    expect(data.hits.map(({ id, excerpt }) => [id, excerpt])).toStrictEqual([
      [ids[1], moreKeywordHits],
      [ids[0], exact],
    ]);
  });

  test("compacted-away phrase-only matches have a positive structured score", async () => {
    const { manager, ids } = rankingSession(["a b original", "unrelated"], true);
    const { data } = await historyTools(manager).search({ query: "a b", priorUserOnly: true });
    expect(data.hits.map(({ id, excerpt }) => [id, excerpt])).toStrictEqual([
      [ids[0], "a b original"],
    ]);
    expect(defined(data.hits[0]).score).toBeGreaterThan(0);
  });

  test("repeating a keyword beyond the cap does not outweigh a shorter result", async () => {
    const shorter = "amber ".repeat(50).trimEnd();
    const repeated = "amber ".repeat(60).trimEnd();
    const { manager, ids } = session(shorter, repeated);
    const { data } = await historyTools(manager).search({ query: "amber" });
    expect(data.hits.map(({ id, excerpt }) => [id, excerpt])).toStrictEqual([
      [defined(ids[0]), shorter],
      [defined(ids[1]), repeated],
    ]);
  });
});
