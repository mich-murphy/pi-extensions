import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import { sonnet } from "./fixtures";
import {
  entry,
  failure,
  fakePi,
  originalTask as user,
  resumeScenario as scenario,
} from "./support/resume-host";

const edit = { type: "context_edit", targetId: "a1", replacement: null };
const minute = 60_000;
const otherModel = { ...sonnet, id: "claude-opus" };
const metadata: ProjectedSessionEntry = {
  sourceEntry: {
    type: "custom",
    id: "metadata",
    parentId: null,
    timestamp: "",
    customType: "other",
  },
  messages: [],
};
const mark = (customType: string) =>
  ({ role: "custom", customType, content: customType, display: true, timestamp: 0 }) as const;

describe("Claude reset ownership", () => {
  test("omits only the matching failed assistant, composing with earlier drafts", () => {
    const h = scenario();
    const failed = failure();
    const draft = { type: "custom", customType: "other-owner", data: { count: 1 } } as const;
    const entries = [draft];
    Object.freeze(entries);
    h.start()(minute, failed);
    expect(h.beforeSettle(failed, { entries })).toStrictEqual({ entries: [draft, edit] });
    expect(entries).toStrictEqual([draft]);
    expect(h.beforeSettle(failed, { entries })).toBeUndefined();
    expect(h.timerCount()).toBe(1);
  });

  test("walks past trailing metadata and omits the latest generated entry ID", () => {
    const h = scenario(fakePi("rpc"));
    const failed = failure();
    const contextEntries = [entry(failure(), "earlier"), entry(failed, "generated-id-7"), metadata];
    h.start()(minute, failed);
    expect(
      h.beforeSettle(failed, {
        context: {
          contextEntries,
          contextMessages: [],
          llmMessages: [],
          pendingMessages: [],
          canContinue: false,
        },
      }),
    ).toStrictEqual({ entries: [{ ...edit, targetId: "generated-id-7" }] });
  });

  test.each([
    [
      "another invocation's identical copy",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>): void => {
        h.start()(minute, { ...failed });
      },
    ],
    [
      "another provider",
      (h: ReturnType<typeof scenario>): void => {
        h.start()(minute, failure({ provider: "other" }));
      },
    ],
    [
      "another model",
      (h: ReturnType<typeof scenario>): void => {
        h.start()(minute, failure({ model: "other" }));
      },
    ],
    [
      "another API",
      (h: ReturnType<typeof scenario>): void => {
        h.start()(minute, failure({ api: "anthropic-messages" }));
      },
    ],
    [
      "a nonterminal turn",
      (h: ReturnType<typeof scenario>): void => {
        h.start()(minute, failure({ stopReason: "stop" }));
      },
    ],
    [
      "before any turn",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>): void => {
        h.resume.beginInvocation(sonnet)(minute, failed);
      },
    ],
    [
      "a prior turn",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        const late = h.start();
        h.turn();
        late(minute, failed);
      },
    ],
    [
      "a prior run",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        h.start()(minute, failed);
        h.start();
      },
    ],
    [
      "a superseded invocation",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        const late = h.start();
        h.resume.beginInvocation(sonnet);
        late(minute, failed);
      },
    ],
    [
      "a non-final invocation with a valid reset",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        h.start()(minute, failed);
        h.resume.beginInvocation(sonnet);
      },
    ],
    [
      "after the turn closed",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        const late = h.start();
        h.fire("turn_end", { type: "turn_end" });
        late(minute, failed);
      },
    ],
    [
      "a selected provider that changed mid-turn",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        const late = h.start();
        h.fire("model_select", { model: { ...sonnet, provider: "other" } });
        late(minute, failed);
      },
    ],
    [
      "an abandoned branch",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        h.start()(minute, failed);
        h.fire("session_tree", { type: "session_tree" });
      },
    ],
    [
      "a closed runtime",
      (h: ReturnType<typeof scenario>, failed: ReturnType<typeof failure>) => {
        h.start();
        h.fire("session_shutdown", { type: "session_shutdown" });
        h.start()(minute, failed);
      },
    ],
    [
      "an ordinary provider outage",
      (h: ReturnType<typeof scenario>) => {
        h.start();
      },
    ],
  ] as const)("ignores a reset or error from %s", (_label, observe) => {
    const h = scenario();
    const failed = failure({ errorMessage: "Connection error." });
    observe(h, failed);
    expect(h.beforeSettle(failed)).toBeUndefined();
    h.settled();
    h.advanceTo(10 * minute);
    expect([h.timerCount(), h.sent, h.notifications, h.appended]).toStrictEqual([0, [], [], []]);
  });

  test.each([
    ["the exact model", { ...sonnet }, { entries: [edit] }],
    ["a different Claude model", otherModel, undefined],
  ] as const)(
    "a selection of %s before settlement fences the correct invocation",
    (_label, model, expected) => {
      const h = scenario();
      const failed = failure();
      const late = h.start();
      late(minute, failed);
      h.fire("model_select", { model, previousModel: sonnet });
      h.fire("model_select", { model: sonnet, previousModel: model });
      late(2 * minute, failed);
      expect(h.beforeSettle(failed)).toStrictEqual(expected);
    },
  );

  test.each(["completed", "aborted"] as const)(
    "consumes a valid reset without scheduling on a %s outcome",
    (outcome) => {
      const h = scenario();
      const failed = failure();
      h.start()(minute, failed);
      expect(h.beforeSettle(failed, { outcome })).toBeUndefined();
      expect(h.beforeSettle(failed)).toBeUndefined();
      expect(h.timerCount()).toBe(0);
    },
  );

  test.each([
    [
      "the failure is already omitted",
      (failed: ReturnType<typeof failure>) => [{ ...entry(failed), messages: [] }],
      [],
    ],
    [
      "a new user message superseded the failure",
      (failed: ReturnType<typeof failure>) => [entry(failed), entry(user, "newer")],
      [],
    ],
    [
      "a successful answer supersedes the failure",
      (failed: ReturnType<typeof failure>) => [
        entry(failed),
        entry(failure({ stopReason: "stop" }), "answered"),
      ],
      [],
    ],
    [
      "a custom message supersedes the failure",
      (failed: ReturnType<typeof failure>): Array<ProjectedSessionEntry> => [
        entry(failed),
        {
          sourceEntry: {
            type: "custom_message",
            id: "custom",
            parentId: null,
            timestamp: "",
            customType: "extension-task",
            content: "new task",
            display: true,
          },
          messages: [],
        },
      ],
      [],
    ],
    ["only metadata remains", () => [metadata], []],
    ["a user message is queued", (failed: ReturnType<typeof failure>) => [entry(failed)], [user]],
  ] as const)("preserves existing activity when %s", (_label, contextEntries, pendingMessages) => {
    const h = scenario();
    const failed = failure();
    h.start()(minute, failed);
    expect(
      h.beforeSettle(failed, {
        context: {
          contextEntries: contextEntries(failed),
          contextMessages: [],
          llmMessages: [],
          pendingMessages: [...pendingMessages],
          canContinue: true,
        },
      }),
    ).toBeUndefined();
    h.settled();
    h.advanceTo(10 * minute);
    expect([h.timerCount(), h.sent]).toStrictEqual([0, []]);
  });

  test("does not replace a continuation another extension already requested", () => {
    const h = scenario();
    const failed = failure();
    h.start()(minute, failed);
    expect(h.beforeSettle(failed, { continue: true })).toBeUndefined();
    expect(h.timerCount()).toBe(0);
  });
});

describe("Claude resume cancellation and transcript", () => {
  test.each([
    [
      "a new user input",
      (h: ReturnType<typeof scenario>): void => {
        h.fire("input", { type: "input", source: "rpc" });
      },
    ],
    [
      "another run",
      (h: ReturnType<typeof scenario>): void => {
        h.start();
      },
    ],
    [
      "a different Claude model",
      (h: ReturnType<typeof scenario>): void => {
        h.fire("model_select", { model: otherModel });
      },
    ],
    [
      "a different provider",
      (h: ReturnType<typeof scenario>): void => {
        h.fire("model_select", { model: { ...sonnet, provider: "anthropic" } });
      },
    ],
    [
      "navigation",
      (h: ReturnType<typeof scenario>): void => {
        h.fire("session_tree", { type: "session_tree" });
      },
    ],
    [
      "shutdown",
      (h: ReturnType<typeof scenario>): void => {
        h.fire("session_shutdown", { type: "session_shutdown" });
      },
    ],
    [
      "abort during settlement",
      (h: ReturnType<typeof scenario>): void => {
        h.settled(true);
      },
    ],
    [
      "turning resume off",
      (h: ReturnType<typeof scenario>): void => {
        h.resume.command("off", h.ctx);
      },
    ],
  ] as const)("cancels on %s without undoing the draft omission", (_label, cancel) => {
    const h = scenario();
    const failed = failure();
    h.start()(minute, failed);
    const result = h.beforeSettle(failed);
    expect(result).toStrictEqual({ entries: [edit] });
    expect(h.timerCount()).toBe(1);
    cancel(h);
    h.advanceTo(10 * minute);
    expect(result).toStrictEqual({ entries: [edit] });
    expect([h.timerCount(), h.widgetText(), h.sent]).toStrictEqual([0, undefined, []]);
  });

  test("extension input, exact model selection, and querying status do not cancel the wait", () => {
    const h = scenario();
    expect(h.fail()).toStrictEqual({ entries: [edit] });
    expect(h.fire("input", { type: "input", source: "extension" })).toStrictEqual({
      action: "continue",
    });
    h.fire("model_select", { model: { ...sonnet } });
    h.resume.command("", h.ctx);
    expect(h.notifications.at(-1)).toStrictEqual({
      text: "Claude resume is on for this session.",
      level: "info",
    });
    expect(h.appended).toStrictEqual([]);
    h.advanceTo(minute);
    expect(h.sent).toHaveLength(1);
  });

  test.each(["claude-resume", "retry", "auto-resume"])(
    "renders %s dimly and omits only resume markers from context",
    (name) => {
      const h = scenario();
      const render = h.renderers.get(name);
      const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>` };
      const options = { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" };
      expect(
        render?.({ content: "Resumed offline" }, options, theme).render(100).join("\n").trim(),
      ).toBe("<dim>↻ Resumed offline</dim>");
      expect(
        render?.({ content: [{ type: "text", text: "not a string" }] }, options, theme)
          .render(100)
          .join("\n")
          .trim(),
      ).toBe("<dim>↻ </dim>");
      const kept: Array<AgentMessage> = [user, failure(), mark("other")];
      const messages = [mark(name), ...kept];
      Object.freeze(messages);
      expect(h.fire("context", { type: "context", messages })).toStrictEqual({ messages: kept });
      expect(messages).toStrictEqual([mark(name), ...kept]);
      expect(h.fire("context", { type: "context", messages: kept })).toBeUndefined();
    },
  );
});

describe("Claude resume session preference and non-interactive reporting", () => {
  afterEach(() => vi.unstubAllEnvs());

  test("honors a legacy off setting only for its own session and persists an explicit on", () => {
    const session = SessionManager.inMemory();
    session.appendCustomEntry("pi-retry-toggle", {
      version: 1,
      enabled: false,
      sessionId: session.getSessionId(),
    });
    const h = scenario(fakePi("rpc", session));
    expect(h.fail()).toBeUndefined();
    h.resume.command("on", h.ctx);
    expect(h.appended).toStrictEqual([
      {
        customType: "pi-claude-resume-toggle",
        data: { version: 1, enabled: true, sessionId: session.getSessionId() },
      },
    ]);
    expect(scenario(fakePi("rpc", session)).fail()).toStrictEqual({ entries: [edit] });
    const fork = SessionManager.inMemory();
    fork.appendCustomEntry("pi-claude-resume-toggle", {
      version: 1,
      enabled: false,
      sessionId: session.getSessionId(),
    });
    expect(scenario(fakePi("rpc", fork)).fail()).toStrictEqual({ entries: [edit] });
  });

  test("off cancels before attempting the save and a failed write does not overwrite the last saved preference", () => {
    const session = SessionManager.inMemory();
    const host = fakePi("rpc", session);
    const writes: Array<number> = [];
    const h = scenario({
      ...host,
      pi: {
        ...host.pi,
        appendEntry() {
          writes.push(host.timerCount());
          throw new Error("synthetic disk failure");
        },
      },
    });
    expect(h.fail()).toStrictEqual({ entries: [edit] });
    h.resume.command("off", h.ctx);
    expect(h.notifications.at(-1)).toStrictEqual({
      text: "Claude resume is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      level: "warning",
    });
    expect(writes).toStrictEqual([0]);
    expect(h.fail()).toBeUndefined();
    h.advanceTo(5 * minute);
    expect(h.sent).toStrictEqual([]);
    expect(scenario(fakePi("rpc", session)).fail()).toStrictEqual({ entries: [edit] });
  });

  test.each([
    ["wrong version", (sessionId: string) => ({ version: 2, enabled: true, sessionId })],
    ["non-boolean flag", (sessionId: string) => ({ version: 1, enabled: "on", sessionId })],
    ["null data", () => null],
  ] as const)("reopening skips a trailing saved setting with %s", (_label, data) => {
    const session = SessionManager.inMemory();
    const h = scenario(fakePi("rpc", session));
    h.resume.command("off", h.ctx);
    session.appendCustomEntry("pi-claude-resume-toggle", data(session.getSessionId()));
    const reopened = scenario(fakePi("rpc", session));
    expect(reopened.fail()).toBeUndefined();
    expect(reopened.timerCount()).toBe(0);
  });

  test("compaction does not reset the session preference", () => {
    const session = SessionManager.inMemory();
    session.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
    const h = scenario(fakePi("rpc", session));
    h.resume.command("off", h.ctx);
    const keep = session.appendMessage({ role: "user", content: "retained task", timestamp: 2 });
    session.appendCompaction("earlier context", keep, 4000);
    const reopened = scenario(fakePi("rpc", session));
    expect(session.buildSessionProjection().messages).toContainEqual({
      role: "user",
      content: "retained task",
      timestamp: 2,
    });
    expect(reopened.fail()).toBeUndefined();
    expect(reopened.timerCount()).toBe(0);
  });

  test.each([5_400_000, 172_800_000, 8_640_000_000_000_000])(
    "JSON reports the raw reset %s even when off or outside the wait range",
    (reset) => {
      const h = scenario(fakePi("json"));
      h.resume.command("off", h.ctx);
      expect(h.fail(reset)).toBeUndefined();
      expect(h.appended.at(-1)).toStrictEqual({
        customType: "claude-resume",
        data: { resetsAt: reset },
      });
      h.advanceTo(10 * minute);
      expect([h.timerCount(), h.sent, h.stderr]).toStrictEqual([0, [], []]);
    },
  );

  test.each([
    ["UTC", 5_400_000, "1970-01-01T01:30:00.000+00:00"],
    ["Australia/Melbourne", Date.UTC(2026, 11, 19, 2, 40), "2026-12-19T13:40:00.000+11:00"],
    ["Asia/Tokyo", 8_640_000_000_000_000, "+275760-09-13T00:00:00.000Z"],
  ] as const)(
    "print reports an already omitted limit on stderr in %s, not via a timer or JSON entry",
    (zone, reset, time) => {
      vi.stubEnv("TZ", zone);
      const h = scenario(fakePi("print"));
      const failed = failure();
      h.resume.command("off", h.ctx);
      const preferenceEntries = [...h.appended];
      h.start()(reset, failed);
      expect(
        h.beforeSettle(failed, {
          context: {
            contextEntries: [{ ...entry(failed), messages: [] }],
            contextMessages: [],
            llmMessages: [],
            pendingMessages: [],
            canContinue: false,
          },
        }),
      ).toBeUndefined();
      h.settled();
      h.advanceTo(10 * minute);
      expect([h.timerCount(), h.sent, h.appended, h.stderr]).toStrictEqual([
        0,
        [],
        preferenceEntries,
        [`Usage limit resets at ${time}`],
      ]);
    },
  );
});
