import { describe, expect, test, vi } from "vitest";
import { searchHistoryOutput } from "../history.ts";
import { defined, session } from "./history-fixture.ts";

function substringWork(
  method: "indexOf" | "includes",
  needle: string,
  texts: Array<string>,
  query = needle,
) {
  const { manager, ids } = session(...texts);
  const branch = manager.getBranch();
  const probe = vi.spyOn(String.prototype, method);
  try {
    const { data } = searchHistoryOutput(branch, { query });
    const lengths = probe.mock.calls.flatMap(([term], i) => {
      const haystack: unknown = probe.mock.contexts[i];
      return term === needle && typeof haystack === "string" ? [haystack.length] : [];
    });
    return { data, ids, lengths };
  } finally {
    probe.mockRestore();
  }
}

describe("substring work in the history search tool", () => {
  test("indexing ordinary text does not split it into case-folding runs", () => {
    const body = "CASE ORDERS LOOKUP ENTRY";
    const { manager } = session(body);
    const branch = manager.getBranch();
    const probe = vi.spyOn(String.prototype, "split");
    let foldedBody: boolean;
    let total: number;
    try {
      total = searchHistoryOutput(branch, { query: "orders" }).data.total;
      foldedBody = probe.mock.contexts.includes(body);
    } finally {
      probe.mockRestore();
    }
    expect(total).toBe(1);
    expect(foldedBody).toBe(false);
  });

  test("repeated occurrences reuse one vocabulary word instead of probing it per message", () => {
    const { data, lengths } = substringWork(
      "indexOf",
      "needle",
      Array.from({ length: 30 }, (_, i) => `needle message${i}`),
    );
    expect(data.total).toBe(30);
    expect(lengths.filter((length) => length === "needle".length).length).toBeLessThanOrEqual(2);
  });

  test("an absent keyword needs at most one substring probe in a small vocabulary", () => {
    const texts = Array.from({ length: 100 }, (_, i) => `word${i} ordinary`);
    const { data, lengths } = substringWork("indexOf", "absentterm", texts);
    expect(data.total).toBe(0);
    expect(lengths).toHaveLength(1);
  });

  test.each([1_048_575, 1_048_576])(
    "a filled vocabulary block with a %i-unit token does not grow on the next word",
    (size) => {
      const { data, lengths } = substringWork("indexOf", "absentterm", [
        "a".repeat(size),
        "another word",
      ]);
      expect(data.total).toBe(0);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(size + 1);
    },
  );

  test.each(["status", "commongeneric"])(
    "a selective phrase only verifies messages with its rare word, even before %s",
    (last) => {
      const phrase = `common needlethimble ${last}`;
      const texts = [...Array.from({ length: 30 }, () => `common unrelated ${last}`), phrase];
      const { data, ids, lengths } = substringWork("includes", phrase, texts, `"${phrase}"`);
      expect(defined(data.hits[0]).id).toBe(ids.at(-1));
      expect(lengths).toHaveLength(1);
    },
  );
});
