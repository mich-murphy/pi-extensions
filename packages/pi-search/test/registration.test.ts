import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { arrays, sampledFrom } from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, expectTypeOf, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import searchExtension from "../index.ts";
import { registerSearch } from "../search.ts";
import type { SearchRegistration } from "../search.ts";
import { defined, heading, session, user } from "./history-fixture.ts";
import { builtin, host, load, toolNames } from "./registered-fixture.ts";

const active = [...builtin, ...toolNames];
const entryType = "pi-search-toggle";
const source = Type.Union(
  ["user", "assistant", "tool_call", "tool_result", "user_bash", "custom", "summary"].map((value) =>
    Type.Literal(value),
  ),
);
const meta = {
  id: Type.String(),
  source,
  tool: Type.Optional(Type.String()),
  isError: Type.Optional(Type.Boolean()),
  timestamp: Type.String(),
  beforeCompaction: Type.Boolean(),
};
const searchContract = Type.Object({
  total: Type.Number(),
  hits: Type.Array(Type.Object({ ...meta, score: Type.Number(), excerpt: Type.String() })),
  error: Type.Optional(Type.String()),
});
const readContract = Type.Object({
  found: Type.Boolean(),
  parts: Type.Array(Type.Object({ ...meta, text: Type.String(), truncated: Type.Boolean() })),
  truncated: Type.Boolean(),
});

function saved(manager: ReturnType<typeof session>["manager"]) {
  return manager
    .getEntries()
    .flatMap((entry) => (entry.type === "custom" ? [[entry.customType, entry.data]] : []));
}

const actions = [
  "start",
  "compact",
  "tree plain",
  "tree compacted",
  "off",
  "on",
  "toggle",
  "invalid",
] as const;
type Action = (typeof actions)[number];

async function activationScenario(
  sequence: ReadonlyArray<Action>,
  report: (label: Action) => void,
) {
  const { manager, ids } = session("plain");
  const driver = load(manager);
  const plain = defined(ids[0]);
  let compacted = manager.appendCompaction("summary", plain, 50);
  manager.branch(plain);
  let hasCompaction = false;
  let enabled = true;
  for (const action of sequence) {
    switch (action) {
      case "start": {
        driver.emit("session_start");
        break;
      }
      case "compact": {
        compacted = manager.appendCompaction("summary", plain, 50);
        hasCompaction = true;
        driver.emit("session_compact");
        break;
      }
      case "tree plain": {
        manager.branch(plain);
        hasCompaction = false;
        driver.emit("session_tree");
        break;
      }
      case "tree compacted": {
        manager.branch(compacted);
        hasCompaction = true;
        driver.emit("session_tree");
        break;
      }
      case "off": {
        enabled = false;
        await driver.command(" off ");
        break;
      }
      case "on": {
        enabled = true;
        await driver.command(" on ");
        break;
      }
      case "toggle": {
        enabled = !enabled;
        await driver.command(" \t ");
        break;
      }
      case "invalid": {
        await driver.command("ON");
        break;
      }
    }
    report(action);
    assert.deepEqual(
      driver.pi.getActiveTools(),
      enabled && hasCompaction ? active : builtin,
      action,
    );
  }
}

describe("history tools registered with Pi", () => {
  test("Pi ExtensionAPI can register both tools without changing activation", () => {
    expectTypeOf<ExtensionAPI>().toExtend<SearchRegistration>();
    const driver = host();
    registerSearch(driver.pi, driver.scheduler);
    expect([...driver.tools.keys()]).toStrictEqual(toolNames);
    for (const [name, contract] of [
      ["search_history", searchContract],
      ["read_history", readContract],
    ] as const) {
      const definition = driver.tools.get(name)?.definition;
      expect(definition).toMatchObject({
        defaultActive: false,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        namespace: {
          name: "history",
          description: "Search and read entries from the current session's branch history.",
        },
      });
      expect(definition).not.toHaveProperty("promptGuidelines");
      expect(definition).toHaveProperty("outputSchema", contract);
    }
    expect(driver.pi.getActiveTools()).toStrictEqual(builtin);
    expect(driver.changes).toStrictEqual([]);
  });

  test("registered help tells the model how to search and when to read more", () => {
    const driver = load(session().manager);
    const search = defined(driver.tools.get("search_history")).definition;
    const read = defined(driver.tools.get("read_history")).definition;
    expect(search).toHaveProperty("parameters.required", ["query"]);
    expect(read).toHaveProperty("parameters.required", ["id"]);
    for (const [definition, path, pattern] of [
      [search, "label", /search.*history/iu],
      [
        search,
        "description",
        /without searching.*alternative keywords.*boost a phrase.*require a match/su,
      ],
      [search, "parameters.properties.query.description", /keywords.*"phrases".*\/regex\/flags/iu],
      [search, "parameters.properties.limit.description", /default 6/u],
      [
        search,
        "parameters.properties.priorUserOnly.description",
        /only user messages.*compaction/su,
      ],
      [read, "label", /read.*history/iu],
      [read, "description", /only if the excerpt is insufficient.*truncated/su],
      [read, "parameters.properties.id.description", /id from search_history/u],
      [read, "parameters.properties.before.description", /before.*max 10/u],
      [read, "parameters.properties.after.description", /after.*max 10/u],
    ] as const) {
      expect(definition).toHaveProperty(path, expect.stringMatching(pattern));
    }
    expect(driver.commandDescription()).toMatch(/history after compaction.*on or off/u);
  });

  test("turning search off discards a pending warming slice immediately", async () => {
    const { manager } = session("before");
    manager.appendCompaction("summary", null, 50);
    const driver = load(manager);
    driver.emit("session_start");
    await driver.command("off");
    const reads = driver.reads();
    driver.step();
    expect(driver.reads()).toBe(reads);
    expect(driver.queue).toHaveLength(0);
  });

  test("turning search back on never revives a slice queued before turning it off", async () => {
    const { manager } = session("before");
    manager.appendCompaction("summary", null, 50);
    const driver = load(manager);
    driver.emit("session_start");
    await driver.command("off");
    await driver.command("on");
    const reads = driver.reads();
    driver.step();
    expect(driver.reads()).toBe(reads);
    expect(driver.queue).toHaveLength(1);
    driver.step();
    expect(driver.reads()).toBe(reads + 1);
  });

  test("both tools return schema-valid outcomes with identical IDs, text, order and compaction flags", async () => {
    const { manager, ids } = session("needle first\nline", "needle second");
    const [first, second] = manager.getBranch();
    assert.ok(first);
    assert.ok(second);
    manager.appendCompaction("summary", second.id, 50);
    const driver = load(manager);
    const match = await driver.run("search_history", { query: "/needle/" });
    expect(Value.Check(searchContract, match.structuredContent)).toBe(true);
    expect(match).toStrictEqual({
      content: [
        {
          type: "text",
          text: `2 matching parts; top 2 by relevance:\n\n${heading(second.id, second.timestamp)}\n  needle second\n\n${heading(first.id, first.timestamp, "user", true)}\n  needle first line`,
        },
      ],
      details: undefined,
      structuredContent: {
        total: 2,
        hits: [
          {
            id: second.id,
            source: "user",
            timestamp: second.timestamp,
            beforeCompaction: false,
            score: 1,
            excerpt: "needle second",
          },
          {
            id: first.id,
            source: "user",
            timestamp: first.timestamp,
            beforeCompaction: true,
            score: 1,
            excerpt: "needle first line",
          },
        ],
      },
    });
    assert.ok(Value.Check(searchContract, match.structuredContent));
    const raw = ["needle second", "needle first\nline"];
    for (const [i, hit] of match.structuredContent.hits.entries()) {
      const value = await driver.run("read_history", { id: hit.id, after: 0 });
      expect(Value.Check(readContract, value.structuredContent)).toBe(true);
      expect(value).toStrictEqual({
        content: [
          { type: "text", text: `${heading(hit.id, hit.timestamp, "user", i === 1)}\n${raw[i]}` },
        ],
        details: undefined,
        structuredContent: {
          found: true,
          truncated: false,
          parts: [
            {
              id: ids[1 - i],
              source: "user",
              timestamp: hit.timestamp,
              beforeCompaction: i === 1,
              text: raw[i],
              truncated: false,
            },
          ],
        },
      });
    }
    for (const query of ["zebra", "", "/[/"]) {
      const value = await driver.run("search_history", { query });
      expect(Value.Check(searchContract, value.structuredContent)).toBe(true);
    }
    const missing = await driver.run("read_history", { id: "missing" });
    expect(Value.Check(readContract, missing.structuredContent)).toBe(true);
  });

  test(
    "each lifecycle event and command leaves only the eligible tools active, in order",
    async () => {
      const coverage = await reachRun(propertySettings(50), actions, async (tc, hit) => {
        await activationScenario(
          tc.draw(arrays(sampledFrom(actions), { minSize: 1, maxSize: 25 })),
          hit,
        );
      });
      expect([...coverage.keys()]).toStrictEqual(actions);
    },
    propertyTimeout(2500, 50),
  );

  test("only valid search commands save and report changes, with a note before compaction", async () => {
    const { manager } = session("before");
    const driver = load(manager);
    driver.emit("session_start");
    for (const arg of [" off ", " \t ", "ON", "later", "on off"]) {
      await driver.command(arg);
    }
    expect(driver.notices).toStrictEqual([
      ["History search is off for this session.", "info"],
      [
        "History search is on for this session. The search tools appear after the first compaction.",
        "info",
      ],
      ...Array.from({ length: 3 }, () => ["Usage: /search [on|off]", "warning"]),
    ]);
    expect(saved(manager)).toStrictEqual(
      [false, true].map((enabled) => [
        entryType,
        { version: 1, enabled, sessionId: manager.getSessionId() },
      ]),
    );
    manager.appendCompaction("summary", null, 50);
    driver.emit("session_compact");
    driver.emit("session_compact");
    driver.emit("session_tree");
    expect(driver.changes).toStrictEqual([active]);
    await driver.command(" off ");
    await driver.command(" on ");
    expect(driver.notices.slice(-2)).toStrictEqual([
      ["History search is off for this session.", "info"],
      ["History search is on for this session.", "info"],
    ]);
    expect(driver.changes).toStrictEqual([active, builtin, active]);
  });

  test("a failed save still withdraws the tools and warns that the change is temporary", async () => {
    const { manager } = session("before");
    manager.appendCompaction("summary", null, 50);
    const driver = load(manager, true);
    driver.emit("session_start");
    await driver.command("off");
    expect(driver.pi.getActiveTools()).toStrictEqual(builtin);
    expect(saved(manager)).toStrictEqual([]);
    expect(driver.notices).toStrictEqual([
      [
        "History search is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
    ]);
    const reopened = load(manager);
    reopened.emit("session_start");
    expect(reopened.pi.getActiveTools()).toStrictEqual(active);
  });

  test("reopening uses the last valid versioned setting for this session only", async () => {
    const { manager } = session("old message");
    manager.appendCompaction("summary", null, 50);
    const prev = load(manager);
    await prev.command("off");
    const sessionId = manager.getSessionId();
    manager.appendCustomEntry(entryType, {
      version: 1,
      enabled: true,
      sessionId: "another-session",
    });
    manager.appendCustomEntry(entryType, { version: 2, enabled: true, sessionId });
    manager.appendCustomEntry(entryType, { version: 1, enabled: "true", sessionId });
    manager.appendCustomEntry("unrelated-toggle", { version: 1, enabled: true, sessionId });
    const reopened = load(manager);
    reopened.emit("session_start");
    expect(reopened.pi.getActiveTools()).toStrictEqual(builtin);
    await reopened.command("on");
    const again = load(manager);
    again.emit("session_start");
    expect(again.pi.getActiveTools()).toStrictEqual(active);
    expect(saved(manager).at(-1)).toStrictEqual([
      entryType,
      { version: 1, enabled: true, sessionId },
    ]);
  });

  test("warm-up makes progress even when each branch read takes longer than a slice", () => {
    const { manager } = session("before");
    manager.appendCompaction("summary", null, 50);
    const driver = host(manager);
    registerSearch(driver.pi, { defer: driver.scheduler.defer, now: () => driver.reads() * 9 });

    driver.emit("session_start");
    driver.step();
    expect(driver.reads()).toBe(2);
    expect(driver.queue).toHaveLength(0);
  });

  test("warm-up stops at or past its deadline and discards replaced or cancelled work", () => {
    const { manager } = session(...Array.from({ length: 12 }, (_, i) => `entry ${i}`));
    manager.appendCompaction("summary", null, 50);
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
    const driver = load(manager);
    driver.emit("session_start");
    driver.emit("session_tree");
    expect(driver.reads()).toBe(2);
    expect(loaded).toStrictEqual([]);
    expect(driver.queue).toHaveLength(2);
    driver.step();
    expect(driver.reads()).toBe(2);
    driver.step();
    expect(driver.reads()).toBe(3);
    expect(loaded).toStrictEqual(entries.slice(0, 7).map(({ id }) => id));
    expect(driver.queue).toHaveLength(1);
    driver.emit("session_shutdown");
    driver.step();
    expect(driver.reads()).toBe(3);
    expect(loaded).toHaveLength(7);
    expect(driver.queue).toHaveLength(0);
    driver.tickBy(3);
    driver.emit("session_start");
    driver.step();
    expect(loaded).toStrictEqual(entries.slice(0, 9).map(({ id }) => id));
    expect(driver.queue).toHaveLength(1);
    driver.tickBy(1);
    driver.step();
    expect(loaded).toStrictEqual(entries.map(({ id }) => id));
    expect(driver.queue).toHaveLength(0);
  });

  test("the default extension warms the compacted branch on the real event loop", async () => {
    const { manager } = session();
    const id = user(manager, "before");
    manager.appendCompaction("summary", id, 50);
    const driver = host(manager);
    searchExtension(driver.pi);
    driver.emit("session_start");
    expect(driver.pi.getActiveTools()).toStrictEqual(active);
    expect(driver.reads()).toBe(1);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    driver.emit("session_shutdown");
    expect(driver.reads()).toBeGreaterThanOrEqual(2);
  });
});
