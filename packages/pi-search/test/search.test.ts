import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, expectTypeOf, test } from "vitest";
import piSearch from "../index.ts";
import { registerSearch } from "../search.ts";
import type { SearchRegistration } from "../search.ts";
import {
  compacted,
  fakePi,
  manualScheduler,
  EXPECTED_READ_OUTPUT,
  EXPECTED_SEARCH_OUTPUT,
} from "./fake-pi.ts";
import { assistant, idAt, newSession, toolResult, user } from "./session.ts";

const SEARCH_TOOL = "search_history";
const READ_TOOL = "read_history";
const HISTORY_NAMESPACE = {
  name: "history",
  description: "Search and read entries from the current session's branch history.",
} as const;

function counting(session: SessionManager) {
  let calls = 0;

  return {
    calls: () => calls,
    ctx: {
      sessionManager: {
        getEntries: () => session.getEntries(),
        getSessionId: () => session.getSessionId(),
        getBranch: () => {
          calls += 1;
          return session.getBranch();
        },
      },
    },
  };
}

const NEITHER = ["read", "bash"];

describe("registerSearch", () => {
  test("matches the parts of Pi's extension API it uses", () => {
    expectTypeOf<ExtensionAPI>().toExtend<SearchRegistration>();
  });

  test("registers both tools inactive, read-only and without prompt rules", () => {
    const fake = fakePi(newSession());
    registerSearch(fake.pi, manualScheduler().scheduler);

    expect([...fake.tools.keys()]).toStrictEqual([SEARCH_TOOL, READ_TOOL]);

    for (const tool of fake.tools.values()) {
      expect(tool).toMatchObject({
        defaultActive: false,
        annotations: { readOnlyHint: true },
        namespace: HISTORY_NAMESPACE,
      });
      expect(tool).not.toHaveProperty("promptGuidelines");
    }

    expect(fake.tools.get(SEARCH_TOOL)?.outputSchema).toStrictEqual(EXPECTED_SEARCH_OUTPUT);
    expect(fake.tools.get(READ_TOOL)?.outputSchema).toStrictEqual(EXPECTED_READ_OUTPUT);

    expect(fake.active()).toStrictEqual(NEITHER);
  });

  test("session_tree declares the tools once the branch has a compaction", () => {
    const fake = fakePi(compacted());
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_tree");
    fake.emit("session_tree");

    expect(fake.active()).toStrictEqual(["read", "bash", SEARCH_TOOL, READ_TOOL]);
  });

  test("warms the index in slices and the tools answer from the branch", async () => {
    const session = compacted();

    for (let n = 0; n < 20; n += 1) {
      user(session, `filler ${n}`);
    }

    const fake = fakePi(session);
    const manual = manualScheduler();
    registerSearch(fake.pi, manual.scheduler);
    fake.emit("session_compact");

    expect(manual.runAll()).toBeGreaterThan(1);

    const search = await fake.tools
      .get(SEARCH_TOOL)
      ?.execute("t1", { query: '"/nix/var/cache"' }, undefined, undefined, {
        sessionManager: session,
      });
    expect(search?.content[0]?.text).toContain("· before compaction");
    expect(Value.Check(EXPECTED_SEARCH_OUTPUT, search?.structuredContent)).toBe(true);

    const read = await fake.tools
      .get(READ_TOOL)
      ?.execute("t2", { id: idAt(session, 0), after: 0 }, undefined, undefined, {
        sessionManager: session,
      });
    expect(read?.content[0]?.text).toContain("/nix/var/cache");
    expect(Value.Check(EXPECTED_READ_OUTPUT, read?.structuredContent)).toBe(true);
  });

  test("neither tool returns an entry from an abandoned branch", async () => {
    const session = newSession();
    const root = user(session, "Pick a toolbar colour.");
    const abandoned = user(session, "Use saffron.");
    session.branch(root);
    const current = user(session, "Use saffron with ochre.");
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    const ctx = { sessionManager: session };

    const search = await fake.tools
      .get(SEARCH_TOOL)
      ?.execute("t1", { query: "saffron" }, undefined, undefined, ctx);
    const read = await fake.tools
      .get(READ_TOOL)
      ?.execute("t2", { id: abandoned }, undefined, undefined, ctx);

    expect(search?.structuredContent).toMatchObject({ total: 1, hits: [{ id: current }] });
    expect(read?.structuredContent).toStrictEqual({ found: false, parts: [], truncated: false });
  });

  test("the executing search cannot crowd out a match or count itself as evidence", async () => {
    const session = compacted();
    const original = user(session, "Use saffron for the toolbar.");
    const past = assistant(session, "", [
      { id: "old", name: SEARCH_TOOL, arguments: { query: "marigold" } },
    ]);
    toolResult(session, "old", SEARCH_TOOL, "No matches.");
    const query = "/saffron|marigold|ochre|vermillion/i";
    const current = assistant(session, "", [
      { id: "other", name: "read", arguments: { path: "ochre" } },
      { id: "active", name: SEARCH_TOOL, arguments: { query } },
    ]);
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    const tool = fake.tools.get(SEARCH_TOOL);
    const result = await tool?.execute("active", { query, limit: 3 }, undefined, undefined, {
      sessionManager: session,
    });

    expect(result?.structuredContent).toMatchObject({
      total: 3,
      hits: [
        { id: current, tool: "read" },
        { id: past, tool: SEARCH_TOOL },
        { id: original, source: "user" },
      ],
    });
    expect(result?.content[0]?.text).toContain("Use saffron");
    expect(result?.content[0]?.text).not.toContain("vermillion");
  });

  test("returns schema-valid structured content for search_history outcomes", async () => {
    const session = newSession();
    user(session, "Run the ledger check.");
    assistant(session, "Running.", [{ id: "c1", name: "bash", arguments: { command: "ls" } }]);
    toolResult(session, "c1", "bash", "ledger failure ".repeat(250), true);
    const kept = user(session, "Carry on.");
    session.appendCompaction("Summary.", kept, 100);

    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    const ctx = { sessionManager: session };
    const callSearch = async (params: { query: string; limit?: number }) =>
      fake.tools.get(SEARCH_TOOL)?.execute("s", params, undefined, undefined, ctx);

    const matched = await callSearch({ query: "ledger failure" });
    const missed = await callSearch({ query: "unmatched-token" });
    const empty = await callSearch({ query: "   " });
    const invalid = await callSearch({ query: "/(/" });

    for (const outcome of [matched, missed, empty, invalid]) {
      expect(Value.Check(EXPECTED_SEARCH_OUTPUT, outcome?.structuredContent)).toBe(true);
    }

    expect(matched?.structuredContent).toMatchObject({
      total: 2,
      hits: [
        {
          id: idAt(session, 2),
          source: "tool_result",
          tool: "bash",
          isError: true,
          beforeCompaction: true,
        },
        {
          id: idAt(session, 0),
          source: "user",
          beforeCompaction: true,
        },
      ],
    });
    expect(missed?.structuredContent).toStrictEqual({ total: 0, hits: [] });
    expect(empty?.structuredContent).toStrictEqual({ total: 0, hits: [], error: "Empty query." });
    expect(invalid?.structuredContent).toStrictEqual({
      total: 0,
      hits: [],
      error: invalid?.content[0]?.text,
    });
    expect(invalid?.content[0]?.text).toMatch(/^Invalid regex: /u);
    expect(Value.Check(EXPECTED_SEARCH_OUTPUT, { total: "bad" })).toBe(false);
  });

  test("returns schema-valid structured content for read_history outcomes", async () => {
    const session = newSession();
    user(session, "Run the ledger check.");
    assistant(session, "Running.", [{ id: "c1", name: "bash", arguments: { command: "ls" } }]);
    toolResult(session, "c1", "bash", "ledger failure ".repeat(250), true);
    const kept = user(session, "Carry on.");
    session.appendCompaction("Summary.", kept, 100);

    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    const ctx = { sessionManager: session };
    const callRead = async (params: { id: string; before?: number; after?: number }) =>
      fake.tools.get(READ_TOOL)?.execute("r", params, undefined, undefined, ctx);

    const found = await callRead({ id: idAt(session, 2), after: 0 });
    const missing = await callRead({ id: "missing-id" });

    expect(Value.Check(EXPECTED_READ_OUTPUT, found?.structuredContent)).toBe(true);
    expect(Value.Check(EXPECTED_READ_OUTPUT, missing?.structuredContent)).toBe(true);
    expect(found?.structuredContent).toMatchObject({
      found: true,
      truncated: false,
      parts: [
        {
          id: idAt(session, 2),
          source: "tool_result",
          tool: "bash",
          isError: true,
          beforeCompaction: true,
          truncated: true,
        },
      ],
    });
    expect(missing?.structuredContent).toStrictEqual({ found: false, parts: [], truncated: false });
    expect(Value.Check(EXPECTED_READ_OUTPUT, { found: true })).toBe(false);
  });

  test("shutdown stops a pending warm-up before it reads the branch", () => {
    const session = counting(compacted());
    const fake = fakePi(newSession());
    const manual = manualScheduler();
    registerSearch(fake.pi, manual.scheduler);

    fake.emit("session_compact", session.ctx);
    fake.emit("session_shutdown", session.ctx);
    const before = session.calls();

    expect(manual.runAll()).toBe(1);
    expect(session.calls()).toBe(before);
  });

  test("a newer warm-up makes the earlier one stop without work", () => {
    const session = counting(compacted());
    const fake = fakePi(newSession());
    const manual = manualScheduler();
    registerSearch(fake.pi, manual.scheduler);

    fake.emit("session_compact", session.ctx);
    fake.emit("session_tree", session.ctx);
    const before = session.calls();
    const slices = manual.runAll();

    expect(session.calls() - before).toBe(slices - 1);
  });
});

describe("extension factory", () => {
  test("warms on the real event loop", async () => {
    const fake = fakePi(compacted());
    piSearch(fake.pi);
    fake.emit("session_start");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });

    expect(fake.active()).toContain(SEARCH_TOOL);
  });
});
