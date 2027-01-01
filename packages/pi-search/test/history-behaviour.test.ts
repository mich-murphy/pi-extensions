import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { readHistoryOutput, warmIndex } from "../history.ts";
import type { SearchHit } from "../history.ts";
import { heading, session, toolResult, user } from "./history-fixture.ts";
import { historyTools } from "./registered-fixture.ts";

const rocket = "🚀";

function shell(
  manager: SessionManager,
  command: string,
  output: string,
  excluded?: boolean | number,
) {
  const message = {
    role: "bashExecution" as const,
    command,
    output,
    exitCode: 0,
    cancelled: false,
    truncated: false,
    timestamp: 0,
  };
  if (excluded !== undefined) {
    Object.defineProperty(message, "excludeFromContext", { value: excluded, enumerable: true });
  }
  return manager.appendMessage(message);
}

function missing(id: string) {
  return {
    text: `No entry with id ${id} on this branch.`,
    data: { found: false, parts: [], truncated: false },
  };
}

function noMatch(query: string) {
  return {
    text: `No matches for ${JSON.stringify(query)}. Try other keywords.`,
    data: { total: 0, hits: [] },
  };
}

function labels(parts: ReadonlyArray<SearchHit>) {
  return parts.map(({ id, source, excerpt }) => [id, source, excerpt]);
}

async function hits(tools: ReturnType<typeof historyTools>, query: string) {
  const output = await tools.search({ query });
  return output.data.hits.map(({ id, excerpt, score }) => [id, excerpt, score]);
}

function item<T>(items: ReadonlyArray<T>, index: number): T {
  const value = items.at(index);
  if (value === undefined) {
    throw new Error(`Missing fixture item ${index}`);
  }
  return value;
}

function readText(manager: SessionManager, bodies: ReadonlyArray<string>) {
  return manager
    .getBranch()
    .map(({ id, timestamp }, i) => `${heading(id, timestamp)}\n${item(bodies, i)}`)
    .join("\n\n");
}

function observedSlots<T>(entries: Array<T>, accessed: Set<number>) {
  function record(key: PropertyKey) {
    if (typeof key === "string" && /^\d+$/u.test(key)) {
      accessed.add(Number(key));
    }
  }
  const observed = [...entries];
  for (const [i, entry] of entries.entries()) {
    Object.defineProperty(observed, i, {
      get: () => {
        accessed.add(i);
        return entry;
      },
    });
  }
  return new Proxy(observed, {
    has(target, key) {
      record(key);
      return Reflect.has(target, key);
    },
    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      for (const key of keys) {
        record(key);
      }
      return keys;
    },
  });
}

describe("history visible to the model", () => {
  test("search names each recorded source without exposing thinking or images", async () => {
    const { manager } = session();
    const tools = historyTools(manager);
    const person = manager.appendMessage({
      role: "user",
      timestamp: 0,
      content: [
        { type: "text", text: "marker user" },
        { type: "image", data: "hiddenImage", mimeType: "image/png" },
        { type: "text", text: "second block" },
      ],
    });
    const assistant = manager.appendMessage(
      fauxAssistantMessage(
        [
          { type: "text", text: "marker assistant" },
          fauxThinking("hiddenThought"),
          fauxToolCall("lookup", { value: "marker call" }, { id: "lookup" }),
        ],
        { timestamp: 0 },
      ),
    );
    const result = toolResult(manager, "lookup", "lookup", "marker result");
    const bash = shell(manager, "marker command", "marker output", false);
    const custom = manager.appendCustomMessageEntry("notice", "marker custom", true);
    const compact = manager.appendCompaction("marker compaction", person, 42);
    const summary = manager.branchWithSummary(compact, "marker branch");
    const output = await tools.search({ query: "/marker/", limit: 20 });
    const expected = [
      [bash, "user_bash", "marker command marker output"],
      [summary, "summary", "marker branch"],
      [compact, "summary", "marker compaction"],
      [custom, "custom", "marker custom"],
      [result, "tool_result", "marker result"],
      [assistant, "assistant", "marker assistant"],
      [assistant, "tool_call", '{"value":"marker call"}'],
      [person, "user", "marker user second block"],
    ] as const;
    expect(labels(output.data.hits)).toStrictEqual(expected);
    expect(output.data.total).toBe(8);
    expect(output.data.hits.map(({ tool, isError }) => [tool, isError])).toStrictEqual(
      [undefined, undefined, undefined, undefined, "lookup", undefined, "lookup", undefined].map(
        (tool) => [tool, undefined],
      ),
    );
    const byId = Map.groupBy(expected, ([id]) => id);
    for (const id of new Set(output.data.hits.map((hit) => hit.id))) {
      const detail = await tools.read({ id, after: 0 });
      expect(detail.data.found).toBe(true);
      expect(detail.data.parts.map((part) => [part.id, part.source])).toStrictEqual(
        byId.get(id)?.map(([entry, source]) => [entry, source]),
      );
    }
    await expect(tools.search({ query: "hiddenImage hiddenThought" })).resolves.toStrictEqual(
      noMatch("hiddenImage hiddenThought"),
    );
  });

  test("both registered tools follow a branch switch, including an empty branch", async () => {
    const { manager, ids } = session("topic root", "topic abandoned");
    const tools = historyTools(manager);
    const root = item(ids, 0);
    const abandoned = item(ids, 1);
    await expect(hits(tools, "/topic/")).resolves.toStrictEqual([
      [abandoned, "topic abandoned", 1],
      [root, "topic root", 1],
    ]);
    const beforeSwitch = await tools.read({ id: abandoned });
    expect(beforeSwitch.data.parts.map(({ id }) => id)).toStrictEqual([abandoned]);
    manager.branch(root);
    const current = user(manager, "topic current");
    const output = await tools.search({ query: "/topic/" });
    expect(output.data.total).toBe(2);
    expect(labels(output.data.hits)).toStrictEqual([
      [current, "user", "topic current"],
      [root, "user", "topic root"],
    ]);
    await expect(tools.read({ id: abandoned })).resolves.toStrictEqual(missing(abandoned));
    const afterSwitch = await tools.read({ id: root });
    expect(afterSwitch.data.parts.map(({ id }) => id)).toStrictEqual([root, current]);
    await expect(historyTools(session().manager).search({ query: "topic" })).resolves.toStrictEqual(
      noMatch("topic"),
    );
  });

  test("only shell commands with absent or false exclusions appear in search and read", async () => {
    const { manager, ids } = session("anchor");
    const tools = historyTools(manager);
    const first = shell(manager, "secret bash", "secret output", true);
    const second = shell(manager, "secret bash", "secret output", 1);
    const visible = shell(manager, "visible bash", "visible output", false);
    const unspecified = shell(manager, "default bash", "default output");
    await expect(tools.search({ query: "secret" })).resolves.toStrictEqual(noMatch("secret"));
    await expect(tools.search({ query: "/secret/" })).resolves.toStrictEqual(noMatch("/secret/"));
    const regex = await tools.search({ query: "/bash/" });
    expect(regex.data.total).toBe(2);
    expect(regex.data.hits.map(({ id, excerpt, score }) => [id, excerpt, score])).toStrictEqual([
      [unspecified, "default bash default output", 1],
      [visible, "visible bash visible output", 1],
    ]);
    for (const [query, id, text] of [
      ["visible", visible, "visible bash visible output"],
      ["default", unspecified, "default bash default output"],
    ] as const) {
      const result = await tools.search({ query });
      expect(result.data.total).toBe(1);
      expect(labels(result.data.hits)).toStrictEqual([[id, "user_bash", text]]);
    }
    for (const id of [first, second]) {
      const output = await tools.read({ id, after: 0 });
      expect(output.data.parts).toStrictEqual([]);
      expect(output.text).toBe("");
    }
    const window = await tools.read({ id: item(ids, 0), after: 4 });
    expect(window.data.parts.map(({ id, text }) => [id, text])).toStrictEqual([
      [ids[0], "anchor"],
      [visible, "visible bash\nvisible output"],
      [unspecified, "default bash\ndefault output"],
    ]);
  });

  test("saved settings, labels and model changes never add conversation text", async () => {
    const { manager, ids } = session("marker old");
    const tools = historyTools(manager);
    const first = item(ids, 0);
    manager.appendCustomEntry("pi-search-toggle", {
      version: 1,
      enabled: false,
      sessionId: manager.getSessionId(),
    });
    manager.appendLabelChange(first, "marker labelled");
    manager.appendModelChange("offline", "marker model");
    const last = user(manager, "marker recent");
    const output = await tools.search({ query: "/marker|pi-search-toggle|history-session/" });
    expect(output.data.total).toBe(2);
    expect(labels(output.data.hits)).toStrictEqual([
      [last, "user", "marker recent"],
      [first, "user", "marker old"],
    ]);
    const entries = manager.getBranch();
    const timeline = await tools.read({ id: last, before: 4 });
    const firstTime = item(entries, 0).timestamp;
    const lastTime = item(entries, -1).timestamp;
    expect(timeline).toStrictEqual({
      text: `${heading(first, firstTime)}\nmarker old\n\n${heading(last, lastTime)}\nmarker recent`,
      data: {
        found: true,
        truncated: false,
        parts: [
          {
            id: first,
            timestamp: firstTime,
            source: "user",
            beforeCompaction: false,
            text: "marker old",
            truncated: false,
          },
          {
            id: last,
            timestamp: lastTime,
            source: "user",
            beforeCompaction: false,
            text: "marker recent",
            truncated: false,
          },
        ],
      },
    });
  });

  test("system entries and session settings do not contribute hits or read text", async () => {
    const { manager, ids } = session("needle original");
    const system = manager.appendMessage({
      role: "system",
      content: "needle system prompt",
      timestamp: 0,
    });
    const info = manager.appendSessionInfo("needle session name");
    const thinking = manager.appendThinkingLevelChange("high");
    const usage = manager.appendUsage(
      "needle usage",
      "offline",
      "test",
      fauxAssistantMessage("").usage,
    );
    const last = user(manager, "needle latest");
    const tools = historyTools(manager);
    const output = await tools.search({ query: "/needle/" });
    expect(labels(output.data.hits)).toStrictEqual([
      [last, "user", "needle latest"],
      [ids[0], "user", "needle original"],
    ]);
    for (const id of [system, info, thinking, usage.id]) {
      const detail = await tools.read({ id, after: 0 });
      expect(detail.data).toStrictEqual({ found: true, parts: [], truncated: false });
      expect(detail.text).toBe("");
    }
  });

  test("substring search ignores case and folds Greek final sigma without shifting İstanbul", async () => {
    const { manager, ids } = session(
      "Billing LEDGER",
      `${"İ".repeat(2500)} İstanbul ${"b".repeat(2600)}`,
      "ΟΔΟΣ",
      "BEFOREİAFTER",
    );
    const tools = historyTools(manager);
    for (const [query, id, text] of [
      ["dger", ids[0], "Billing LEDGER"],
      ["İstanbul", ids[1], `…${"İ".repeat(559)} İstanbul ${"b".repeat(1031)}…`],
      ["οδος", ids[2], "ΟΔΟΣ"],
      ["before", ids[3], "BEFOREİAFTER"],
      ["after", ids[3], "BEFOREİAFTER"],
      ["beforeİafter", ids[3], "BEFOREİAFTER"],
    ] as const) {
      const output = await tools.search({ query });
      expect(output.data.total).toBe(1);
      expect(labels(output.data.hits)).toStrictEqual([[id, "user", text]]);
    }
  });

  test("phrase boosts exact matches without requiring them, including punctuated chunks", async () => {
    const { manager, ids } = session(
      "pi-retry/index.ts",
      "pi retry index ts",
      "blue moon",
      "moon blue",
    );
    const tools = historyTools(manager);
    const phrase = await tools.search({ query: '"blue moon"' });
    expect(phrase.data.hits.map(({ id }) => id)).toStrictEqual([ids[2], ids[3]]);
    const path = await tools.search({ query: "pi-retry/index.ts" });
    expect(path.data.hits.map(({ id }) => id)).toStrictEqual([ids[0], ids[1]]);
    const punct = session("arrow --> here", "plain text", "arrow ==>! here");
    const arrow = historyTools(punct.manager);
    const result = await arrow.search({ query: '"-->"' });
    expect(result.data.total).toBe(1);
    expect(labels(result.data.hits)).toStrictEqual([[punct.ids[0], "user", "arrow --> here"]]);
    const bare = await arrow.search({ query: "==>!" });
    expect(bare.data.total).toBe(1);
    expect(labels(bare.data.hits)).toStrictEqual([[punct.ids[2], "user", "arrow ==>! here"]]);
  });

  test("quoted NUL and NUL-space-h only match the part that actually contains them", async () => {
    const { manager, ids } = session("plain text", "nul \u0000 here");
    const tools = historyTools(manager);
    for (const query of ['"\u0000"', '"\u0000 h"']) {
      const output = await tools.search({ query });
      expect(output.data.total).toBe(1);
      expect(labels(output.data.hits)).toStrictEqual([[ids[1], "user", "nul \u0000 here"]]);
    }
  });

  test("a quoted NUL in the middle or at the end cannot cross the join between parts", async () => {
    const genuine = "literal -->\u0000++ here";
    const { manager, ids } = session("ends with -->", "++ starts here", genuine);
    const tools = historyTools(manager);
    for (const query of ['"-->\u0000++"', '"-->\u0000"']) {
      const output = await tools.search({ query });
      expect(output.data.total).toBe(1);
      expect(labels(output.data.hits)).toStrictEqual([[ids[2], "user", genuine]]);
    }
  });

  test("blank, unmatched and malformed queries give distinct model-facing replies", async () => {
    const { manager } = session("a striped antelope");
    const tools = historyTools(manager);
    for (const query of ["", " \t\n"]) {
      await expect(tools.search({ query })).resolves.toStrictEqual({
        text: "Empty query.",
        data: { total: 0, hits: [], error: "Empty query." },
      });
    }
    await expect(tools.search({ query: "zebra" })).resolves.toStrictEqual(noMatch("zebra"));
    const invalid = await tools.search({ query: "/[/" });
    expect(invalid.text).toMatch(/^Invalid regex: .*Unterminated character class/u);
    expect(invalid.text).not.toContain("SyntaxError:");
    expect(invalid.data).toStrictEqual({ total: 0, hits: [], error: invalid.text });
  });

  test("regex searches original text, respects case and multiline flags, and scans past the start", async () => {
    const { manager, ids } = session(
      "prefix Needle\nneedle suffix",
      "prefix needle suffix",
      "absent",
    );
    const tools = historyTools(manager);
    await expect(hits(tools, "/Needle/")).resolves.toStrictEqual([
      [ids[0], "prefix Needle needle suffix", 1],
    ]);
    await expect(hits(tools, "/needle/igy")).resolves.toStrictEqual([
      [ids[0], "prefix Needle needle suffix", 1 + Math.log(2)],
      [ids[1], "prefix needle suffix", 1],
    ]);
    await expect(hits(tools, "/^needle/m")).resolves.toStrictEqual([
      [ids[0], "prefix Needle needle suffix", 1],
    ]);
  });

  test("empty regex matches terminate and contribute at most twenty matches per part", async () => {
    const { manager, ids } = session("x".repeat(21));
    const tools = historyTools(manager);
    await expect(hits(tools, "/(?=.)/")).resolves.toStrictEqual([
      [ids[0], "x".repeat(21), 1 + Math.log(20)],
    ]);
    await expect(hits(tools, "/y*/")).resolves.toStrictEqual([
      [ids[0], "x".repeat(21), 1 + Math.log(20)],
    ]);
  });

  test("zero-width Unicode regex counts code points rather than surrogate halves", async () => {
    const { manager, ids } = session("🚀a", "ba");
    const tools = historyTools(manager);
    const ties = [
      [ids[1], "ba", 1 + Math.log(2)],
      [ids[0], "🚀a", 1 + Math.log(2)],
    ];
    await expect(hits(tools, "/(?=.)/u")).resolves.toStrictEqual(ties);
    await expect(hits(tools, "/(?=.)/v")).resolves.toStrictEqual(ties);
    await expect(hits(tools, "/(?=.)/")).resolves.toStrictEqual([
      [ids[0], "🚀a", 1 + Math.log(3)],
      [ids[1], "ba", 1 + Math.log(2)],
    ]);
  });

  test("an early zero-width regex match does not hide the best later cluster", async () => {
    const { manager, ids } = session(`${rocket}${"a".repeat(2000)}needlehook${"b".repeat(1200)}`);
    const tools = historyTools(manager);
    await expect(hits(tools, "/(?=🚀)|needle|hook/u")).resolves.toStrictEqual([
      [ids[0], `…${"a".repeat(560)}needlehook${"b".repeat(1030)}…`, 1 + Math.log(3)],
    ]);
  });

  test("relevance puts the result with both terms ahead of the call", async () => {
    const { manager } = session();
    const tools = historyTools(manager);
    const call = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("run", { value: "appendEvent" }, { id: "run" }), {
        timestamp: 0,
      }),
    );
    const failed = toolResult(manager, "run", "run", "appendEvent TypeError", true);
    const output = await tools.search({ query: "appendEvent TypeError" });
    expect(output.data.total).toBe(2);
    expect(output.data.hits.map(({ id }) => id)).toStrictEqual([failed, call]);
    expect(output.text.split("\n")[0]).toBe("2 matching parts; top 2 by relevance:");
  });

  test("relevance limits shown excerpts without losing duplicate matches from the total", async () => {
    const { manager, ids } = session(...Array.from({ length: 21 }, (_, i) => `key ${i}`), "key 20");
    const tools = historyTools(manager);
    const newest = item(ids, -1);
    const unique = [newest, ...ids.slice(0, 20).toReversed()];
    for (const [options, shown] of [
      [{}, 6],
      [{ limit: 2.9 }, 2],
      [{ limit: -1 }, 1],
      [{ limit: 99 }, 20],
    ] as const) {
      const output = await tools.search({ query: "/key/", ...options });
      expect(output.data.total).toBe(22);
      expect(output.data.hits.map(({ id }) => id)).toStrictEqual(unique.slice(0, shown));
      expect(output.text.split("\n")[0]).toBe(`22 matching parts; top ${shown} by relevance:`);
    }
  });

  test("only compacted-away user messages match and a correction wins by distinct terms and recency", async () => {
    const { manager, ids } = session(
      "Keep build logs for seven days.",
      "Actually, delete the logs from each build after two days.",
      "The build should use the build cache.",
    );
    const tools = historyTools(manager);
    const query = "build logs build";
    const options = { query, priorUserOnly: true };
    const empty = {
      text: "No matching user messages before compaction. Omit priorUserOnly to search the whole branch.",
      data: { total: 0, hits: [] },
    };
    await expect(tools.search(options)).resolves.toStrictEqual(empty);
    manager.appendCompaction("earlier summary build logs", item(ids, 1), 50);
    manager.appendMessage(fauxAssistantMessage("build logs", { timestamp: 0 }));
    const kept = user(manager, "kept build logs");
    manager.appendCompaction("summary build logs", kept, 50);
    const result = await tools.search({ ...options, limit: 1 });
    expect(result.data.total).toBe(3);
    expect(
      result.data.hits.map(({ id, excerpt, score, beforeCompaction }) => [
        id,
        excerpt,
        score,
        beforeCompaction,
      ]),
    ).toStrictEqual([
      [ids[1], "Actually, delete the logs from each build after two days.", 2, true],
    ]);
    const all = await tools.search(options);
    expect(all.data.hits.map(({ id, score }) => [id, score])).toStrictEqual([
      [ids[1], 2],
      [ids[0], 2],
      [ids[2], 1],
    ]);
    await expect(tools.search({ ...options, query: "zebra" })).resolves.toStrictEqual(empty);
  });

  test("prior user history supports a quoted path, bare punctuated path and regex", async () => {
    const { manager, ids } = session("Use a/b/c", "kept a/b/c");
    const tools = historyTools(manager);
    manager.appendCompaction("summary a/b/c", item(ids, 1), 50);
    for (const query of ['"a/b/c"', "a/b/c", String.raw`/a\/b\/c/u`]) {
      const output = await tools.search({ query, priorUserOnly: true });
      expect(output.data.total).toBe(1);
      expect(labels(output.data.hits)).toStrictEqual([[ids[0], "user", "Use a/b/c"]]);
      expect(output.data.hits[0]?.score).toBeGreaterThan(0);
    }
  });

  test("an executing search leaves room for an earlier identical search and a sibling call", async () => {
    const { manager } = session();
    const tools = historyTools(manager);
    const earlier = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("search_history", { query: "needle" }, { id: "reuse" }), {
        timestamp: 0,
      }),
    );
    toolResult(manager, "reuse", "search_history", "finished");
    const current = manager.appendMessage(
      fauxAssistantMessage(
        [
          fauxToolCall("search_history", { query: "needle" }, { id: "reuse" }),
          fauxToolCall("other", { value: "needle" }, { id: "sibling" }),
        ],
        { timestamp: 0 },
      ),
    );
    const output = await tools.search({ query: "/needle/", limit: 1 }, "reuse");
    expect(output.data.total).toBe(2);
    expect(labels(output.data.hits)).toStrictEqual([[current, "tool_call", '{"value":"needle"}']]);
    const all = await tools.search({ query: "/needle/" }, "reuse");
    expect(labels(all.data.hits)).toStrictEqual([
      [current, "tool_call", '{"value":"needle"}'],
      [earlier, "tool_call", '{"query":"needle"}'],
    ]);
  });

  test.each([
    ["abc", "abc/1"],
    ["abc", "abc/1/1"],
    ["abc", "abc/12"],
    ["", "/1"],
  ])(
    "script %j is hidden but its finished sibling with nested ID %j is found",
    async (id, nested) => {
      const { manager, ids } = session("original needle");
      const tools = historyTools(manager);
      const finishedArgs = { code: 'return "finished needle";' };
      const finished = manager.appendMessage(
        fauxAssistantMessage(fauxToolCall("codemode", finishedArgs, { id: nested }), {
          timestamp: 0,
        }),
      );
      toolResult(manager, nested, "codemode", "finished");
      manager.appendMessage(
        fauxAssistantMessage(
          fauxToolCall(
            "codemode",
            { code: 'return tools.search_history({query:"needle"});' },
            { id },
          ),
          { timestamp: 0 },
        ),
      );
      const output = await tools.search({ query: "/needle/", limit: 1 }, nested);
      expect(output.data.total).toBe(2);
      expect(labels(output.data.hits)).toStrictEqual([
        [finished, "tool_call", JSON.stringify(finishedArgs)],
      ]);
      const all = await tools.search({ query: "/needle/" }, nested);
      expect(labels(all.data.hits)).toStrictEqual([
        [finished, "tool_call", JSON.stringify(finishedArgs)],
        [ids[0], "user", "original needle"],
      ]);
    },
  );

  test("non-numeric child IDs do not suppress a script", async () => {
    const { manager } = session();
    const call = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("codemode", { code: "needle" }, { id: "parentsuffix" }), {
        timestamp: 0,
      }),
    );
    const tools = historyTools(manager);
    const output = await tools.search({ query: "/needle/" }, "parent/1suffix");
    expect(labels(output.data.hits)).toStrictEqual([[call, "tool_call", '{"code":"needle"}']]);
    const executing = await tools.search({ query: "/needle/" }, "parentsuffix");
    expect(executing.data.hits).toStrictEqual([]);
  });

  test("a reused ID keeps its historical link while hiding only the new pending call", async () => {
    const { manager } = session();
    const old = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("lookup", { query: "old" }, { id: "reuse" }), {
        timestamp: 0,
      }),
    );
    const reply = toolResult(manager, "reuse", "lookup", "old response");
    const newest = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("lookup", { query: "new" }, { id: "reuse" }), {
        timestamp: 0,
      }),
    );
    const tools = historyTools(manager);
    const query = "/old|new/";
    const finished = await tools.search({ query });
    expect(finished.data.hits.map(({ id }) => id)).toStrictEqual([newest, reply, old]);
    expect(finished.text).toContain('{"query":"new"}\n  → result: old response');
    expect(finished.text).toContain('old response\n  ← call lookup: {"query":"new"}');
    const pending = await tools.search({ query }, "reuse");
    expect(pending.data.hits.map(({ id }) => id)).toStrictEqual([reply, old]);
  });

  test("a result without a recorded call remains searchable under its own ID", async () => {
    const { manager } = session();
    const reply = toolResult(manager, "orphan", "lookup", "orphan response");
    const output = await historyTools(manager).search({ query: "/response/" }, "orphan");
    expect(labels(output.data.hits)).toStrictEqual([[reply, "tool_result", "orphan response"]]);
    expect(output.text).not.toContain("← call");
  });

  test("a call without a result never links to itself", async () => {
    const { manager } = session();
    manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("lookup", { value: "needle" }, { id: "unpaired" }), {
        timestamp: 0,
      }),
    );
    const output = await historyTools(manager).search({ query: "needle" });
    expect(output.data.total).toBe(1);
    expect(output.text).not.toMatch(/← call|→ result/u);
  });

  test("legacy results keep their call preview when the recorded tool name is missing", async () => {
    const { manager } = session();
    const call = fauxToolCall("lookup", { file: "notes.md" }, { id: "legacy" });
    Object.defineProperty(call, "name", { value: undefined });
    manager.appendMessage(fauxAssistantMessage(call, { timestamp: 0 }));
    toolResult(manager, "legacy", "lookup", "legacy result marker");
    const output = await historyTools(manager).search({ query: "/legacy result marker/" });
    expect(output.text).toContain('← call : {"file":"notes.md"}');
    expect(output.text).not.toContain("undefined");
  });

  test("excerpts flatten short text and center the longest window on a deep match", async () => {
    const deep = `${"a".repeat(2000)}needle${"b".repeat(1200)}`;
    const { manager, ids } = session(deep);
    const tools = historyTools(manager);
    for (const query of ["needle", "/needle/"]) {
      const output = await tools.search({ query });
      expect(labels(output.data.hits)).toStrictEqual([
        [ids[0], "user", `…${"a".repeat(560)}needle${"b".repeat(1034)}…`],
      ]);
    }
    const short = session("needle\n\t short");
    await expect(hits(historyTools(short.manager), "/needle/")).resolves.toStrictEqual([
      [short.ids[0], "needle short", 1],
    ]);
    const cluster = session(`needle ${"a".repeat(2000)}needle hook${"b".repeat(1200)}`);
    const clustered = await historyTools(cluster.manager).search({ query: "needle hook" });
    expect(labels(clustered.data.hits)).toStrictEqual([
      [cluster.ids[0], "user", `…${"a".repeat(560)}needle hook${"b".repeat(1029)}…`],
    ]);
  });

  test("search excerpts omit whole surrogate pairs at both cut edges", async () => {
    const end = session(`${"a".repeat(1599)}🚀`);
    await expect(hits(historyTools(end.manager), "/a/")).resolves.toStrictEqual([
      [end.ids[0], `${"a".repeat(1599)}…`, 1 + Math.log(20)],
    ]);
    const start = session(`🚀${"a".repeat(559)}needle${"a".repeat(1600)}`);
    const fromStart = await historyTools(start.manager).search({ query: "needle" });
    expect(labels(fromStart.data.hits)).toStrictEqual([
      [start.ids[0], "user", `…${"a".repeat(559)}needle${"a".repeat(1034)}…`],
    ]);
  });

  test("call and result headers carry exact metadata and link previews omit split pairs", async () => {
    const { manager } = session();
    const tools = historyTools(manager);
    const args = { value: `${"a".repeat(133)}🚀` };
    const call = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("lookup", args, { id: "err" }), { timestamp: 0 }),
    );
    const resultBody = `${"a".repeat(239)}🚀`;
    const result = toolResult(manager, "err", "lookup", resultBody, true);
    const good = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall("lookup", { value: "fine" }, { id: "ok" }), {
        timestamp: 0,
      }),
    );
    const goodResult = toolResult(manager, "ok", "lookup", "all\n good");
    manager.appendCompaction("summary", good, 50);
    const branch = manager.getBranch();
    const argsText = JSON.stringify(args);
    const callTime = item(branch, 0).timestamp;
    const resultTime = item(branch, 1).timestamp;
    const goodTime = item(branch, 2).timestamp;
    await expect(tools.search({ query: "/a{200}/" })).resolves.toStrictEqual({
      text: `1 matching parts; top 1 by relevance:\n\n${heading(result, resultTime, "tool_result:lookup (error)", true)}\n  ${resultBody}\n  ← call lookup: {"value":"${"a".repeat(133)}`,
      data: {
        total: 1,
        hits: [
          {
            id: result,
            source: "tool_result",
            tool: "lookup",
            isError: true,
            timestamp: resultTime,
            beforeCompaction: true,
            excerpt: resultBody,
            score: 1,
          },
        ],
      },
    });
    const paired = await tools.search({ query: "/a{130}/", limit: 2 });
    expect(paired.text).toBe(
      `2 matching parts; top 2 by relevance:\n\n${heading(result, resultTime, "tool_result:lookup (error)", true)}\n  ${resultBody}\n  ← call lookup: {"value":"${"a".repeat(133)}\n\n${heading(call, callTime, "tool_call:lookup", true)}\n  ${argsText}\n  → result (error): ${"a".repeat(239)}`,
    );
    const fine = await tools.search({ query: "/fine/" });
    expect(fine.text).toBe(
      `1 matching parts; top 1 by relevance:\n\n${heading(good, goodTime, "tool_call:lookup")}\n  {"value":"fine"}\n  → result: all good`,
    );
    const goodDetail = await tools.read({ id: goodResult, after: 0 });
    expect(goodDetail.data.parts).toStrictEqual([
      {
        id: goodResult,
        source: "tool_result",
        tool: "lookup",
        timestamp: item(branch, 3).timestamp,
        beforeCompaction: false,
        text: "all\n good",
        truncated: false,
      },
    ]);
  });

  test("the latest compaction sets the kept boundary and falls back to its own entry", async () => {
    const { manager, ids } = session("mark old", "mark earlier kept", "mark latest kept");
    const tools = historyTools(manager);
    const first = manager.appendCompaction("mark summary one", item(ids, 1), 50);
    const latest = manager.appendCompaction("mark summary two", item(ids, 2), 50);
    const flags = async () => {
      const output = await tools.search({ query: "/mark/", limit: 20 });
      return output.data.hits.map(({ id, beforeCompaction }) => [id, beforeCompaction]);
    };
    await expect(flags()).resolves.toStrictEqual([
      [latest, false],
      [first, false],
      [ids[2], false],
      [ids[1], true],
      [ids[0], true],
    ]);
    const after = user(manager, "mark after compaction");
    await expect(flags()).resolves.toStrictEqual([
      [after, false],
      [latest, false],
      [first, false],
      [ids[2], false],
      [ids[1], true],
      [ids[0], true],
    ]);
    const abandoned = user(manager, "mark abandoned");
    manager.branch(after);
    const missingBoundary = manager.appendCompaction("mark summary three", abandoned, 50);
    const tail = user(manager, "mark after fallback");
    await expect(flags()).resolves.toStrictEqual([
      [tail, false],
      [missingBoundary, false],
      [after, true],
      [latest, true],
      [first, true],
      [ids[2], true],
      [ids[1], true],
      [ids[0], true],
    ]);
  });

  test("read windows floor and clamp counts, default invalid counts and stop at branch edges", async () => {
    const { manager, ids } = session(...Array.from({ length: 25 }, (_, i) => `entry ${i}`));
    const tools = historyTools(manager);
    const branch = manager.getBranch();
    const middle = item(ids, 12);
    for (const [params, expected] of [
      [{ id: middle }, ids.slice(12, 15)],
      [{ id: middle, before: 1.9, after: 2.9 }, ids.slice(11, 15)],
      [{ id: middle, before: -1, after: -10 }, [middle]],
      [{ id: middle, before: 99, after: 99 }, ids.slice(2, 23)],
      [{ id: item(ids, 0), before: 10, after: 0 }, ids.slice(0, 1)],
      [{ id: item(ids, -1), before: 1, after: 10 }, ids.slice(-2)],
    ] as const) {
      const output = await tools.read(params);
      expect(output.data.parts.map((part) => part.id)).toStrictEqual(expected);
      expect(output.data.found).toBe(true);
      expect(output.data.truncated).toBe(false);
    }
    for (const [before, after] of [
      [Number.NaN, Infinity],
      [-Infinity, Number.NaN],
      [Infinity, -Infinity],
    ]) {
      const output = readHistoryOutput(branch, { id: middle, before, after });
      expect(output.data.parts.map((part) => part.id)).toStrictEqual(ids.slice(12, 15));
    }
    await expect(tools.read({ id: "missing" })).resolves.toStrictEqual(missing("missing"));
  });

  test.each([
    ["a".repeat(3003), "a".repeat(3000), 3],
    [`${"a".repeat(2999)}🚀`, "a".repeat(2999), 2],
  ] as const)("a long read part cuts whole characters (%#)", async (body, retained, cut) => {
    const { manager, ids } = session(body);
    const tools = historyTools(manager);
    const id = item(ids, 0);
    const branch = manager.getBranch();
    const timestamp = item(branch, 0).timestamp;
    await expect(tools.read({ id })).resolves.toStrictEqual({
      text: `${heading(id, timestamp)}\n${retained} …[${cut} chars cut]`,
      data: {
        found: true,
        parts: [
          {
            id,
            source: "user",
            timestamp,
            beforeCompaction: false,
            text: retained,
            truncated: true,
          },
        ],
        truncated: false,
      },
    });
  });

  test("read text truncates at 9001, but not 9000, without cutting structured parts", async () => {
    const two = ["a".repeat(3000), "b".repeat(3000)];
    for (const [size, suffix] of [
      [9000, ""],
      [9001, "\n…[truncated at 9000 characters]"],
    ] as const) {
      const { manager, ids } = session(...two);
      const tools = historyTools(manager);
      const lastBodySize =
        size -
        readText(manager, two).length -
        2 -
        (heading(item(ids, 0), item(manager.getBranch(), 0).timestamp).length + 1);
      const bodies = [...two, "c".repeat(lastBodySize)];
      user(manager, item(bodies, 2));
      const full = readText(manager, bodies);
      expect(full).toHaveLength(size);
      const output = await tools.read({ id: item(ids, 0) });
      expect(output.text).toBe(`${full.slice(0, 9000)}${suffix}`);
      expect(output.data.truncated).toBe(size > 9000);
      expect(output.data.parts.map(({ text, truncated: cut }) => [text, cut])).toStrictEqual(
        bodies.map((text) => [text, false]),
      );
    }
  });

  test("the total read cut backs up over a surrogate pair and leaves all structured parts whole", async () => {
    const bodies = ["a".repeat(3000), "b".repeat(3000), "🚀".repeat(1499)];
    const { manager, ids } = session(...bodies);
    const tools = historyTools(manager);
    const output = await tools.read({ id: item(ids, 0) });
    const expected = readText(manager, bodies).slice(0, 8999);
    expect(expected.endsWith("🚀")).toBe(true);
    expect(output.text).toBe(`${expected}\n…[truncated at 9000 characters]`);
    expect(output.data.truncated).toBe(true);
    expect(output.data.parts.map(({ text, truncated }) => [text, truncated])).toStrictEqual(
      bodies.map((text) => [text, false]),
    );
  });

  test("reading a caller's branch with repeated IDs starts at the first recorded entry", () => {
    const { manager } = session("first text", "later text");
    const first = item(manager.getBranch(), 0);
    const second = item(manager.getBranch(), 1);
    const branch = [first, { ...second, id: first.id }];
    const output = readHistoryOutput(branch, { id: first.id, after: 0 });
    expect(output.data.parts.map(({ text }) => text)).toStrictEqual(["first text"]);
  });

  test("switching to a shorter branch does not walk the cached prefix before rebuilding", () => {
    const { manager } = session("first", "second", "third");
    const entries = manager.getBranch();
    expect(warmIndex(entries, () => true)).toBe(true);
    const branch = entries.slice(0, 2);
    const probe = { reads: 0 };
    Object.defineProperty(branch, 1, {
      get: () => {
        probe.reads++;
        return item(entries, 1);
      },
    });
    expect(warmIndex(branch, () => true)).toBe(true);
    expect(probe.reads).toBe(1);
  });

  test("warming only touches indexed entries and at most the next array slot", () => {
    const { manager } = session("first", "second", "third", "fourth");
    const entries = manager.getBranch();
    const loaded: Array<string> = [];
    for (const entry of entries) {
      const timestamp = entry.timestamp;
      Object.defineProperty(entry, "timestamp", {
        get: () => {
          loaded.push(entry.id);
          return timestamp;
        },
      });
    }
    const accessed = new Set<number>();
    const branch = observedSlots(entries, accessed);
    expect(warmIndex(branch, () => false)).toBe(false);
    expect(loaded).toStrictEqual([]);
    expect([...accessed].filter((slot) => slot > 0)).toStrictEqual([]);
    accessed.clear();
    let calls = 0;
    expect(warmIndex(branch, () => ++calls <= 2)).toBe(false);
    expect(loaded).toStrictEqual(entries.slice(0, 2).map(({ id }) => id));
    expect([...accessed].filter((slot) => slot > 2)).toStrictEqual([]);
    accessed.clear();
    expect(warmIndex(branch, () => false)).toBe(false);
    expect(loaded).toHaveLength(2);
    expect([...accessed].filter((slot) => slot > 2)).toStrictEqual([]);
    expect(warmIndex(branch, () => true)).toBe(true);
    expect(warmIndex(branch, () => false)).toBe(true);
    expect(loaded).toStrictEqual(entries.map(({ id }) => id));
  });
});
