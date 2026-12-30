import assert from "node:assert/strict";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { arrays, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { readHistoryOutput, searchHistoryOutput, warmIndex } from "../history.ts";
import { defined, session, user } from "./history-fixture.ts";
import { historyTools } from "./registered-fixture.ts";

const vocabulary = ["amber", "jade", "lilac", "cyan"] as const;
const fragments = ["AMBER", "jadeite", "lilac", "cyanide", "gold", "-->", "amber -->"] as const;
const stages = [
  "partial",
  "append",
  "compact",
  "diverge",
  "return",
  "term only",
  "phrase only",
  "neither",
] as const;

function rawText(entry: SessionEntry) {
  if (entry.type === "compaction") {
    return entry.summary;
  }
  if (
    entry.type === "message" &&
    entry.message.role === "user" &&
    typeof entry.message.content === "string"
  ) {
    return entry.message.content;
  }
  throw new Error(`Unexpected fixture entry ${entry.type}`);
}

async function checkAgainstScan(
  manager: SessionManager,
  tools: ReturnType<typeof historyTools>,
  word: string,
  id: string,
  cover: (stage: (typeof stages)[number]) => void,
) {
  const branch = manager.getBranch();
  const fresh = structuredClone(branch);
  const params = { query: `${word} "-->"`, limit: 20 };
  const incremental = await tools.search(params);
  assert.deepEqual(incremental, searchHistoryOutput(fresh, params));
  assert.deepEqual(
    await tools.read({ id, before: 2 }),
    readHistoryOutput(fresh, { id, before: 2 }),
  );
  const selected = branch.flatMap((entry) => {
    const text = rawText(entry);
    const term = text.toLowerCase().includes(word);
    const phrase = text.includes("-->");
    if (!term && !phrase) {
      cover("neither");
    }
    if (term && !phrase) {
      cover("term only");
    }
    if (!term && phrase) {
      cover("phrase only");
    }
    return term || phrase ? [entry.id] : [];
  });
  assert.equal(incremental.data.total, selected.length);
  assert.deepEqual(incremental.data.hits.map((hit) => hit.id).toSorted(), selected.toSorted());
}

describe("incremental history indexing", () => {
  test(
    "a changing branch agrees with a fresh index and a direct OR scan of terms and phrases",
    async () => {
      await reachRun(propertySettings(50), stages, async (tc, hit) => {
        const texts = tc.draw(
          arrays(arrays(sampledFrom(fragments), { maxSize: 5 }), { minSize: 3, maxSize: 12 }),
        );
        const word = tc.draw(sampledFrom(vocabulary));
        const { manager, ids } = session(...texts.map((parts, i) => `${parts.join(" ")} #${i}`));
        const tools = historyTools(manager);
        const root = defined(ids[0]);
        const second = defined(ids[1]);
        const allowance = tc.draw(integers({ minValue: 0, maxValue: ids.length - 1 }));
        let left = allowance;
        assert.equal(
          warmIndex(manager.getBranch(), () => left-- > 0),
          false,
        );
        await checkAgainstScan(manager, tools, word, second, hit);
        hit("partial");
        const appended = user(manager, `${word} #appended`);
        await checkAgainstScan(manager, tools, word, appended, hit);
        hit("append");
        const originalTip = manager.appendCompaction("summary --> #compacted", second, 50);
        await checkAgainstScan(manager, tools, word, second, hit);
        hit("compact");
        manager.branch(root);
        const other = user(manager, "alternative --> #forked");
        await checkAgainstScan(manager, tools, word, other, hit);
        hit("diverge");
        manager.branch(originalTip);
        await checkAgainstScan(manager, tools, word, other, hit);
        hit("return");
      });
    },
    propertyTimeout(2500, 50),
  );

  test(
    "distinct supplementary characters straddling either excerpt edge are omitted whole",
    async () => {
      await reachRun(propertySettings(40), ["left cut", "right cut"], (tc, hit) => {
        const [codePoint, offset] = tc.draw(
          tuples(
            integers({ minValue: 0x1_00_00, maxValue: 0x10_ff_ff }),
            integers({ minValue: 0, maxValue: 800 }),
          ),
        );
        const symbol = String.fromCodePoint(codePoint);
        const prefix = "a".repeat(offset);
        const left = session(`${prefix}${symbol}${"a".repeat(559)}needle${"b".repeat(1700)}`);
        const right = session(`${"a".repeat(1599)}${symbol}${prefix}`);
        assert.deepEqual(
          searchHistoryOutput(left.manager.getBranch(), { query: "needle" }).data.hits.map(
            (part) => [part.id, part.excerpt],
          ),
          [[left.ids[0], `…${"a".repeat(559)}needle${"b".repeat(1034)}…`]],
        );
        hit("left cut");
        assert.deepEqual(
          searchHistoryOutput(right.manager.getBranch(), { query: "/a/" }).data.hits.map((part) => [
            part.id,
            part.excerpt,
          ]),
          [[right.ids[0], `${"a".repeat(1599)}…`]],
        );
        hit("right cut");
      });
    },
    propertyTimeout(2000, 40),
  );
});
