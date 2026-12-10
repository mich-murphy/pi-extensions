import type { ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, expectTypeOf, test } from "vitest";
import piSearch from "../index.ts";
import {
  HISTORY_NAMESPACE,
  READ_OUTPUT,
  READ_TOOL,
  registerSearch,
  SEARCH_OUTPUT,
  SEARCH_TOOL,
  SETTING_TYPE,
} from "../search.ts";
import type { SearchRegistration } from "../search.ts";
import { compacted, fakePi, manualScheduler } from "./fake-pi.ts";
import { assistant, idAt, newSession, toolResult, user } from "./session.ts";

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

const BOTH = ["read", "bash", SEARCH_TOOL, READ_TOOL];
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

    expect(fake.tools.get(SEARCH_TOOL)?.outputSchema).toBe(SEARCH_OUTPUT);
    expect(fake.tools.get(READ_TOOL)?.outputSchema).toBe(READ_OUTPUT);

    expect(fake.active()).toStrictEqual(NEITHER);
  });

  test.each(["session_start", "session_tree"])(
    "%s leaves the tools undeclared on a branch without a compaction",
    (event) => {
      const session = newSession();
      user(session, "hello");
      const fake = fakePi(session);
      registerSearch(fake.pi, manualScheduler().scheduler);
      fake.emit(event);

      expect(fake.active()).toStrictEqual(NEITHER);
    },
  );

  test.each(["session_start", "session_compact", "session_tree"])(
    "%s declares the tools once the branch has a compaction",
    (event) => {
      const fake = fakePi(compacted());
      registerSearch(fake.pi, manualScheduler().scheduler);
      fake.emit(event);
      fake.emit(event);

      expect(fake.active()).toStrictEqual(BOTH);
    },
  );

  test("/tree onto a branch without a compaction withdraws the tools", () => {
    const session = newSession();
    const root = user(session, "start");
    const kept = user(session, "Carry on.");
    session.appendCompaction("Summary.", kept, 100);
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_compact");
    session.branch(root);
    fake.emit("session_tree");

    expect(fake.active()).toStrictEqual(NEITHER);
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
    expect(Value.Check(SEARCH_OUTPUT, search?.structuredContent)).toBe(true);

    const read = await fake.tools
      .get(READ_TOOL)
      ?.execute("t2", { id: idAt(session, 0), after: 0 }, undefined, undefined, {
        sessionManager: session,
      });
    expect(read?.content[0]?.text).toContain("/nix/var/cache");
    expect(Value.Check(READ_OUTPUT, read?.structuredContent)).toBe(true);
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
      expect(Value.Check(SEARCH_OUTPUT, outcome?.structuredContent)).toBe(true);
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
    expect(Value.Check(SEARCH_OUTPUT, { total: "bad" })).toBe(false);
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

    expect(Value.Check(READ_OUTPUT, found?.structuredContent)).toBe(true);
    expect(Value.Check(READ_OUTPUT, missing?.structuredContent)).toBe(true);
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
    expect(Value.Check(READ_OUTPUT, { found: true })).toBe(false);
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

describe("/search", () => {
  test("off withdraws the tools and saves the setting for this session", async () => {
    const session = compacted();
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_start");
    await fake.command("off");

    expect(fake.active()).toStrictEqual(NEITHER);
    expect(fake.notices).toStrictEqual(["History search is off for this session."]);
    expect(session.getEntries().at(-1)).toMatchObject({
      type: "custom",
      customType: SETTING_TYPE,
      data: { version: 1, enabled: false, sessionId: "session-a" },
    });
  });

  test("a reopened session restores its saved setting", async () => {
    const session = compacted();
    const first = fakePi(session);
    registerSearch(first.pi, manualScheduler().scheduler);
    first.emit("session_start");
    await first.command("off");

    const reopened = fakePi(session, NEITHER);
    registerSearch(reopened.pi, manualScheduler().scheduler);
    reopened.emit("session_start");
    reopened.emit("session_compact");

    expect(reopened.active()).toStrictEqual(NEITHER);
  });

  test("a setting saved by another session id is ignored", () => {
    const session = compacted();
    session.appendCustomEntry(SETTING_TYPE, { version: 1, enabled: false, sessionId: "other" });
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_start");

    expect(fake.active()).toStrictEqual(BOTH);
  });

  test("on before a compaction says when the tools appear", async () => {
    const session = newSession();
    user(session, "hello");
    const fake = fakePi(session);
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_start");
    await fake.command("on");

    expect(fake.active()).toStrictEqual(NEITHER);
    expect(fake.notices).toStrictEqual([
      "History search is on for this session. The search tools appear after the first compaction.",
    ]);
  });

  test("a failed save still applies the setting and says so", async () => {
    const fake = fakePi(compacted());
    registerSearch(fake.pi, manualScheduler().scheduler);
    fake.emit("session_start");
    fake.failSaves(true);
    await fake.command("off");
    fake.failSaves(false);
    await fake.command("on");

    expect(fake.active()).toStrictEqual(BOTH);
    expect(fake.notices).toStrictEqual([
      "History search is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      "History search is on for this session.",
    ]);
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
