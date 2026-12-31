import type { CustomEntry, CustomMessageEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { readSessionSetting, saveSessionSetting } from "../session-setting.ts";
import type { SettingHost, SettingSession } from "../session-setting.ts";
import { sessionToggle } from "../session-toggle.ts";
import type { SessionToggle, ToggleContext } from "../session-toggle.ts";

function custom(customType: string, data: unknown, index: number): CustomEntry {
  return {
    type: "custom",
    customType,
    data,
    id: `entry-${String(index)}`,
    parentId: index === 0 ? null : `entry-${String(index - 1)}`,
    timestamp: "2026-01-01T00:00:00Z",
  };
}

function saved(enabled: boolean, sessionId: string) {
  return { version: 1, enabled, sessionId };
}

function memory(sessionId: string, initial: ReturnType<SettingSession["getEntries"]> = []) {
  const rows = [...initial];
  const session = {
    getEntries: vi.fn<SettingSession["getEntries"]>(() => [...rows]),
    getSessionId: () => sessionId,
  } satisfies SettingSession;
  const appendEntry = vi.fn<SettingHost["appendEntry"]>((type, data) => {
    rows.push(custom(type, data, rows.length));
  });
  return { session, appendEntry };
}

function getSessionId(): never {
  throw new Error("session closed");
}

const unreadableMessage = new Error("save failed");
Object.defineProperty(unreadableMessage, "message", {
  get() {
    throw new Error("cannot read message");
  },
});
const unprintable: unknown = Object.create(null);

describe("session setting", () => {
  test("reads false with extra metadata, and reads the newest valid matching row", () => {
    const { session } = memory("current", [
      custom(
        "example-toggle",
        { version: 1, enabled: false, sessionId: "current", extra: "metadata" },
        0,
      ),
      custom("pi-demo-toggle", saved(true, "current"), 1),
      custom("pi-demo-toggle", saved(false, "current"), 2),
    ]);
    expect(readSessionSetting(session, "example-toggle")).toBe(false);
    expect(readSessionSetting(session, "pi-demo-toggle")).toBe(false);
  });

  const unrelated: CustomMessageEntry & { data: unknown } = {
    type: "custom_message",
    customType: "pi-demo-toggle",
    data: saved(true, "current"),
    id: "not-a-custom-row",
    parentId: "entry-0",
    timestamp: "2026-01-01T00:00:00Z",
    content: "hello",
    display: false,
  };

  test.each([
    ["version 2", custom("pi-demo-toggle", { ...saved(true, "current"), version: 2 }, 1)],
    ["string version", custom("pi-demo-toggle", { ...saved(true, "current"), version: "1" }, 1)],
    ["missing version", custom("pi-demo-toggle", { enabled: true, sessionId: "current" }, 1)],
    [
      "non-Boolean value",
      custom("pi-demo-toggle", { ...saved(true, "current"), enabled: "on" }, 1),
    ],
    ["non-string ID", custom("pi-demo-toggle", { ...saved(true, "current"), sessionId: 1 }, 1)],
    ["another session ID", custom("pi-demo-toggle", saved(true, "other"), 1)],
    ["another custom type", custom("pi-other-toggle", saved(true, "current"), 1)],
    ["a custom message, not a custom row", unrelated],
  ])("skips %s rather than overriding or losing an older valid setting", (_name, invalid) => {
    const { session } = memory("current", [
      custom("pi-demo-toggle", saved(false, "current"), 0),
      invalid,
    ]);
    expect(readSessionSetting(session, "pi-demo-toggle")).toBe(false);
    expect(
      readSessionSetting(memory("current", [invalid]).session, "pi-demo-toggle"),
    ).toBeUndefined();
  });

  test("a copied session-a row is not a setting for session-b", () => {
    const { session } = memory("session-b", [
      custom("pi-demo-toggle", saved(false, "session-a"), 0),
    ]);
    expect(readSessionSetting(session, "pi-demo-toggle")).toBeUndefined();
    expect(readSessionSetting(memory("session-b").session, "pi-demo-toggle")).toBeUndefined();
  });

  test.each([true, false])("appends one exact versioned setting for %s", (value) => {
    const { session, appendEntry } = memory("current");
    expect(saveSessionSetting({ appendEntry }, "supplied-type", value, session)).toBeUndefined();
    expect(appendEntry.mock.calls).toStrictEqual([
      ["supplied-type", { version: 1, enabled: value, sessionId: "current" }],
    ]);
  });

  test.each([
    ["append Error", new Error("disk full"), "disk full"],
    ["append string", "disk full", "disk full"],
    ["append number", 7, "7"],
    ["append object without primitive conversion", unprintable, "Unknown error"],
    ["append Error without a readable message", unreadableMessage, "Unknown error"],
  ])("returns the reason from a failed %s", (_name, thrown, expected) => {
    const { session } = memory("current");
    const appendEntry = vi.fn<SettingHost["appendEntry"]>(() => {
      const invocation = (function* () {
        yield undefined;
      })();
      invocation.throw(thrown);
    });
    expect(saveSessionSetting({ appendEntry }, "supplied-type", false, session)).toBe(expected);
    expect(appendEntry.mock.calls).toStrictEqual([
      ["supplied-type", { version: 1, enabled: false, sessionId: "current" }],
    ]);
  });

  test("a failing session ID lookup returns its reason without appending", () => {
    const { appendEntry } = memory("current");
    expect(saveSessionSetting({ appendEntry }, "supplied-type", false, { getSessionId })).toBe(
      "session closed",
    );
    expect(appendEntry).not.toHaveBeenCalled();
  });

  const demo = { name: "demo", label: "Demo", description: "Choose the demo state" };

  test.each([
    { name: "no row defaults on", rows: [], defaults: {}, expected: true },
    { name: "no row can default off", rows: [], defaults: { startsOn: false }, expected: false },
    {
      name: "a copied off row leaves the default on",
      rows: [custom("pi-demo-toggle", saved(false, "session-a"), 0)],
      defaults: { startsOn: true },
      expected: true,
    },
    {
      name: "saved true overrides an off default",
      rows: [custom("pi-demo-toggle", saved(true, "session-b"), 0)],
      defaults: { startsOn: false },
      expected: true,
    },
    {
      name: "latest saved false overrides an on default",
      rows: [
        custom("pi-demo-toggle", saved(true, "session-b"), 0),
        custom("pi-demo-toggle", saved(false, "session-b"), 1),
      ],
      defaults: {},
      expected: false,
    },
  ])("lazily restores on the first read: $name", ({ rows, defaults, expected }) => {
    const { session, appendEntry } = memory("session-b", rows);
    const changed = vi.fn<(next: boolean, ctx: ToggleContext) => void>();
    const toggle = sessionToggle({ appendEntry }, { ...demo, ...defaults, changed });
    expect(session.getEntries).not.toHaveBeenCalled();
    expect(toggle.enabled(session)).toBe(expected);
    expect(changed).not.toHaveBeenCalled();
    expect(appendEntry).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "the latest saved false",
      defaults: {},
      rows: [
        custom("pi-demo-toggle", saved(true, "current"), 0),
        custom("pi-demo-toggle", saved(false, "current"), 1),
      ],
    },
    { name: "the configured off default", defaults: { startsOn: false }, rows: [] },
  ])("the first bare command toggles $name and persists the result", async ({ defaults, rows }) => {
    const { session, appendEntry } = memory("current", rows);
    const changed = vi.fn<(next: boolean, ctx: ToggleContext) => void>();
    const ctx = { sessionManager: session, ui: { notify: vi.fn<ToggleContext["ui"]["notify"]>() } };
    const options = { ...demo, ...defaults, changed };
    const fresh = () => sessionToggle({ appendEntry }, options);
    const toggle = fresh();
    expect(session.getEntries).not.toHaveBeenCalled();
    await toggle.command.handler("", ctx);
    expect(changed.mock.calls).toStrictEqual([[true, ctx]]);
    expect(changed.mock.calls[0]?.[1]).toBe(ctx);
    expect(appendEntry.mock.calls).toStrictEqual([
      ["pi-demo-toggle", { version: 1, enabled: true, sessionId: "current" }],
    ]);
    expect(ctx.ui.notify.mock.calls).toStrictEqual([["Demo is on for this session.", "info"]]);
    expect(fresh().enabled(session)).toBe(true);
    expect(appendEntry).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  test("updates the value before changed, then saves, gets the note and notifies even for the same value", async () => {
    const { session, appendEntry } = memory("current");
    const events: Array<ReadonlyArray<unknown>> = [];
    const ctx = {
      sessionManager: session,
      ui: {
        notify: (message: string, level: string) => {
          events.push(["notify", message, level]);
        },
      },
    };
    const host: SettingHost = {
      appendEntry: (type, data) => {
        events.push(["append", type, data]);
        appendEntry(type, data);
      },
    };
    const toggle: SessionToggle<ToggleContext> = sessionToggle(host, {
      ...demo,
      changed: (value, received) => {
        events.push(["changed", value, received === ctx, toggle.enabled(session)]);
      },
      note: (value) => {
        events.push(["note", value]);
        return ` Note ${String(value)}.`;
      },
    });
    const expected = [
      ["changed", false, true, false],
      ["append", "pi-demo-toggle", { version: 1, enabled: false, sessionId: "current" }],
      ["note", false],
      ["notify", "Demo is off for this session. Note false.", "info"],
    ];
    await toggle.command.handler("off", ctx);
    expect(events.splice(0)).toStrictEqual(expected);
    await toggle.command.handler("off", ctx);
    expect(events).toStrictEqual(expected);
  });

  test("a failed save leaves the toggle applied, warns without the raw reason, and can be retried", async () => {
    const { session, appendEntry } = memory("current", [
      custom("pi-demo-toggle", saved(true, "current"), 0),
    ]);
    appendEntry.mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    const ctx = { sessionManager: session, ui: { notify: vi.fn<ToggleContext["ui"]["notify"]>() } };
    const changed = vi.fn<(next: boolean, ctx: ToggleContext) => void>();
    const fresh = () =>
      sessionToggle(
        { appendEntry },
        { ...demo, changed, note: (value) => ` Note ${String(value)}.` },
      );
    const toggle = fresh();
    await toggle.command.handler("off", ctx);
    expect(toggle.enabled(session)).toBe(false);
    expect(fresh().enabled(session)).toBe(true);
    expect(ctx.ui.notify.mock.calls).toStrictEqual([
      [
        "Demo is off for this session. Note false. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
    ]);
    ctx.ui.notify.mockClear();
    await toggle.command.handler("off", ctx);
    expect(fresh().enabled(session)).toBe(false);
    expect(ctx.ui.notify.mock.calls).toStrictEqual([
      ["Demo is off for this session. Note false.", "info"],
    ]);
    expect(changed.mock.calls).toStrictEqual([
      [false, ctx],
      [false, ctx],
    ]);
    expect(appendEntry.mock.calls).toStrictEqual([
      ["pi-demo-toggle", { version: 1, enabled: false, sessionId: "current" }],
      ["pi-demo-toggle", { version: 1, enabled: false, sessionId: "current" }],
    ]);
  });
});
