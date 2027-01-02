import type { CustomEntry, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import scrollback from "../index";
import type { ScrollContext, ScrollRegistration } from "../index";
import {
  group,
  present,
  host,
  layoutSlot,
  LAYOUT_NODE,
  numbered,
  rows,
  setLayout,
  user,
  useTheme,
  viewport,
} from "./support/pi";

const off = "Scrollback is off for this session.";
const on = "Scrollback is on for this session.";

function custom(data: unknown, customType = "pi-scrollback-toggle"): CustomEntry {
  return {
    type: "custom",
    customType,
    data,
    id: "setting",
    parentId: null,
    timestamp: "2026-01-01T00:00:00.000Z",
  };
}

function registration(
  theme: ExtensionUIContext["theme"],
  root?: Component,
  sessionId = "session-a",
  entries: Array<CustomEntry> = [],
) {
  const { tui, repaint } = host(root);
  type Handler = Parameters<ScrollRegistration["on"]>[1];
  const events = new Map<"session_start" | "session_shutdown", Handler>();
  type Command = Parameters<ScrollRegistration["registerCommand"]>[1];
  const commands = new Map<string, Command>();
  const notify = vi.fn<(message: string, level: "info" | "warning") => void>();
  const widgets = new Map<string, Component & { dispose?: () => void }>([
    ["other", rows("another widget")],
  ]);
  const mounts: Array<Component & { dispose?: () => void }> = [];
  const setWidget = vi.fn<ScrollContext["ui"]["setWidget"]>((key, content) => {
    widgets.get(key)?.dispose?.();
    widgets.delete(key);
    if (typeof content === "function") {
      const widget = content(tui, theme);
      mounts.push(widget);
      widgets.set(key, widget);
    }
  });
  const ctx = {
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
    ui: { theme, setWidget, notify },
  };
  const appendEntry = vi.fn<ScrollRegistration["appendEntry"]>((type, data) => {
    entries.push(custom(data, type));
  });
  scrollback({
    on: (name, handler) => {
      events.set(name, handler);
    },
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    appendEntry,
  });
  return {
    tui,
    repaint,
    notify,
    setWidget,
    widgets,
    mounts,
    commands,
    appendEntry,
    entries,
    start(mode = "tui") {
      present(events.get("session_start"))(
        { type: "session_start", reason: "startup" },
        { ...ctx, mode },
      );
    },
    shutdown() {
      present(events.get("session_shutdown"))({ type: "session_shutdown", reason: "quit" }, ctx);
    },
    async command(args: string) {
      return present(commands.get("scrollback")).handler(args, ctx);
    },
  };
}

let theme: ExtensionUIContext["theme"];

describe("Scrollback session commands and lifecycle", () => {
  beforeEach(() => {
    theme = useTheme();
  });
  afterEach(() => vi.unstubAllGlobals());

  test("The default row toggles off with no argument and back on with only whitespace", async () => {
    const view = viewport();
    const session = registration(theme, view.root);
    expect([...session.commands.keys()]).toStrictEqual(["scrollback"]);
    expect(present(session.commands.get("scrollback")).description).toMatch(
      /prompt row.*on or off/u,
    );
    session.start();
    view.frame();
    view.scroll.scrollTo(6);
    const foreground = vi.spyOn(theme, "fg");
    const background = vi.spyOn(theme, "bg");
    const painted = view.frame();
    const sticky = painted.lines[0];
    expect(theme.getFgAnsi("muted")).not.toBe(theme.getFgAnsi("error"));
    expect(sticky).toContain(theme.getFgAnsi("muted"));
    expect(sticky).toContain(theme.getBgAnsi("userMessageBg"));
    expect(sticky).not.toContain(theme.getFgAnsi("error"));
    expect(painted.text[0]).toBe("❯ earlier");
    expect(foreground).toHaveBeenCalledWith("muted", `❯ earlier${" ".repeat(31)}`);
    expect(background).toHaveBeenCalledWith("userMessageBg", expect.stringContaining("❯ earlier"));
    foreground.mockRestore();
    background.mockRestore();
    expect(session.setWidget).toHaveBeenNthCalledWith(1, "scrollback", expect.any(Function));
    await session.command("");
    expect(session.setWidget).toHaveBeenNthCalledWith(2, "scrollback", undefined);
    expect(session.notify.mock.calls).toStrictEqual([[off, "info"]]);
    const without = view.frame().text;
    expect(without).toStrictEqual([...numbered("reply-", 9, 3), "dock-0", "dock-1", "dock-2"]);
    expect(session.widgets.get("other")?.render(40)).toStrictEqual(["another widget"]);
    await session.command("  ");
    expect(session.setWidget).toHaveBeenNthCalledWith(3, "scrollback", expect.any(Function));
    expect(session.mounts[1]).not.toBe(session.mounts[0]);
    expect(session.notify.mock.calls).toStrictEqual([
      [off, "info"],
      [on, "info"],
    ]);
    expect(view.frame().text[0]).toBe("❯ earlier");
  });

  test("Repeated explicit commands confirm without rebuilding or reclearing the widget", async () => {
    const session = registration(theme);
    session.start();
    await session.command(" on ");
    await session.command("on");
    expect(session.mounts).toHaveLength(1);
    expect(session.repaint).not.toHaveBeenCalled();
    await session.command(" off ");
    await session.command("off");
    expect(session.repaint).toHaveBeenCalledOnce();
    expect(session.setWidget.mock.calls).toStrictEqual([
      ["scrollback", expect.any(Function)],
      ["scrollback", undefined],
    ]);
    expect(session.notify.mock.calls).toStrictEqual([
      [on, "info"],
      [on, "info"],
      [off, "info"],
      [off, "info"],
    ]);
  });

  test("Explicit off is inert if no widget has ever mounted", async () => {
    const session = registration(theme);
    await session.command("off");
    await session.command("off");
    expect(session.setWidget).not.toHaveBeenCalled();
    expect(session.repaint).not.toHaveBeenCalled();
    expect(session.notify.mock.calls).toStrictEqual([
      [off, "info"],
      [off, "info"],
    ]);
  });

  test("Turning off before start blocks mounting, and restart retires the reenabled adapter before mounting", async () => {
    const session = registration(theme);
    await session.command("off");
    session.start();
    expect(session.setWidget).not.toHaveBeenCalled();
    await session.command("on");
    expect(session.mounts).toHaveLength(1);
    const root = viewport();
    session.tui.layoutRoot = root.root;
    present(session.mounts[0]).render(40);
    expect(root.root[LAYOUT_NODE]().entries).toHaveLength(3);
    const install = present(session.setWidget.getMockImplementation());
    session.setWidget.mockImplementationOnce((key, content) => {
      expect(layoutSlot(root.root)).toBeUndefined();
      install(key, content);
    });
    session.start();
    expect(session.mounts).toHaveLength(2);
    expect(session.repaint).toHaveBeenCalledTimes(3);
    expect(present(session.mounts[0]).render(40)).toStrictEqual([]);
    expect(root.root[LAYOUT_NODE]().entries).toHaveLength(3);
    session.shutdown();
    expect(root.root[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("An installer that fails before mounting can be retried with explicit on", async () => {
    const session = registration(theme);
    await session.command("off");
    session.setWidget.mockImplementationOnce(() => {
      throw new Error("no terminal");
    });
    await session.command("on").catch(() => undefined);
    expect(session.mounts).toHaveLength(0);
    await session.command("on");
    expect(session.mounts).toHaveLength(1);
    expect(session.setWidget).toHaveBeenCalledTimes(2);
    expect(session.widgets.get("scrollback")).toBe(session.mounts[0]);
    expect(session.notify).toHaveBeenLastCalledWith(on, "info");
  });

  test("Pi disposing its active widget makes explicit on mount a replacement", async () => {
    const session = registration(theme);
    session.start();
    present(session.mounts[0]).dispose?.();
    await session.command("on");
    expect(session.mounts).toHaveLength(2);
    expect(session.widgets.get("scrollback")).toBe(session.mounts[1]);
    expect(session.repaint).toHaveBeenCalledOnce();
  });

  test("Late disposal of the first widget does not make the second widget absent", async () => {
    const session = registration(theme);
    session.start();
    session.start();
    present(session.mounts[0]).dispose?.();
    await session.command("on");
    expect(session.mounts).toHaveLength(2);
    expect(session.widgets.get("scrollback")).toBe(session.mounts[1]);
    expect(session.repaint).toHaveBeenCalledOnce();
  });

  test("Invalid arguments warn without changing the setting used by the next toggle", async () => {
    const session = registration(theme);
    session.start();
    for (const invalid of ["maybe", "o", "onward", "off now", "ON"]) {
      await session.command(invalid);
    }
    expect(session.notify.mock.calls).toStrictEqual(
      Array.from({ length: 5 }, () => ["Usage: /scrollback [on|off]", "warning"]),
    );
    expect(session.setWidget).toHaveBeenCalledOnce();
    expect(session.repaint).not.toHaveBeenCalled();
    expect(session.appendEntry).not.toHaveBeenCalled();
    await session.command("");
    expect(session.notify).toHaveBeenLastCalledWith(off, "info");
    expect(session.setWidget).toHaveBeenLastCalledWith("scrollback", undefined);
  });

  test("Fresh registration restores the newest valid setting for its own session only", async () => {
    const original = registration(theme);
    original.start();
    await original.command("off");
    expect(original.appendEntry.mock.calls).toStrictEqual([
      ["pi-scrollback-toggle", { version: 1, enabled: false, sessionId: "session-a" }],
    ]);
    const entries = [
      custom({ version: 1, enabled: true, sessionId: "session-a" }),
      ...original.entries,
      custom({ version: 2, enabled: true, sessionId: "session-a" }),
      custom({ version: 1, enabled: "true", sessionId: "session-a" }),
      custom({ version: 1, enabled: true, sessionId: 1 }),
      custom({ version: 1, enabled: true, sessionId: "other" }),
      custom({ version: 1, enabled: true, sessionId: "session-a" }, "another-extension"),
    ];
    const reopened = registration(theme, undefined, "session-a", [...entries]);
    reopened.start();
    expect(reopened.setWidget).not.toHaveBeenCalled();
    await reopened.command("");
    expect(reopened.notify.mock.calls).toStrictEqual([[on, "info"]]);
    expect(reopened.mounts).toHaveLength(1);
    const fork = registration(theme, undefined, "session-fork", [...entries]);
    fork.start();
    expect(fork.mounts).toHaveLength(1);
  });

  test("An unsaved toggle still changes the live row and warns about reopen", async () => {
    const session = registration(theme);
    session.start();
    session.appendEntry.mockImplementationOnce(() => {
      throw new Error("read-only session");
    });
    await session.command("off");
    expect(session.widgets.has("scrollback")).toBe(false);
    expect(session.notify.mock.calls).toStrictEqual([
      [
        "Scrollback is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
        "warning",
      ],
    ]);
    expect(session.entries).toStrictEqual([]);
    await session.command("");
    expect(session.mounts).toHaveLength(2);
  });

  test("RPC never installs, and repeated TUI starts and quits dispose once per mount", () => {
    const session = registration(theme);
    session.start("rpc");
    expect(session.setWidget).not.toHaveBeenCalled();
    session.start();
    session.start();
    expect(session.mounts).toHaveLength(2);
    expect(session.repaint).toHaveBeenCalledOnce();
    session.shutdown();
    session.shutdown();
    expect(session.repaint).toHaveBeenCalledTimes(2);
    expect(session.mounts.map((widget) => widget.render(40))).toStrictEqual([[], []]);
  });

  test.each(
    (["restart", "quit", "off"] as const).flatMap((release) =>
      [0, 1].map((own) => ({ release, own })),
    ),
  )(
    "Releasing by $release restores both original root slots with own slot on root $own",
    async ({ release, own }) => {
      const views = [
        viewport(group(user("FIRST"), rows(...numbered("first-", 30)))),
        viewport(group(user("SECOND"), rows(...numbered("second-", 30)))),
      ];
      const withOwn = present(views[own]).root;
      setLayout(withOwn, withOwn[LAYOUT_NODE]);
      const before = views.map((view) => layoutSlot(view.root));
      const fg = vi.spyOn(theme, "fg");
      const bg = vi.spyOn(theme, "bg");
      const session = registration(theme, present(views[0]).root);
      session.start();
      const retired = present(session.mounts[0]);
      const saves = views.map((view, i) => {
        session.tui.layoutRoot = view.root;
        retired.render(40);
        view.frame();
        view.scroll.scrollTo(6);
        expect(view.frame().text[0]).toBe(["❯ FIRST", "❯ SECOND"][i]);
        return {
          hook: view.root[LAYOUT_NODE],
          header: present(view.root[LAYOUT_NODE]().entries[0]).component,
        };
      });
      const releaseBy = {
        restart: () => {
          session.tui.layoutRoot = undefined;
          session.start();
        },
        quit: () => {
          session.shutdown();
        },
        off: async () => session.command("off"),
      };
      await releaseBy[release]();
      fg.mockClear();
      bg.mockClear();
      expect(views.map((view) => layoutSlot(view.root))).toStrictEqual(before);
      expect(retired.render(40)).toStrictEqual([]);
      for (const [i, { hook, header }] of saves.entries()) {
        expect(hook.call(present(views[i]).root).entries).toHaveLength(2);
        expect(header.render(40)).toStrictEqual([]);
      }
      expect(fg).not.toHaveBeenCalled();
      expect(bg).not.toHaveBeenCalled();
    },
  );

  test("Switching roots while off preserves a later foreign wrapper without retired theme calls", async () => {
    const a = viewport();
    const b = viewport();
    const fg = vi.spyOn(theme, "fg");
    const bg = vi.spyOn(theme, "bg");
    const session = registration(theme, b.root);
    session.start();
    await session.command("off");
    session.tui.layoutRoot = a.root;
    await session.command("on");
    a.frame();
    a.scroll.scrollTo(6);
    expect(a.frame().text[0]).toBe("❯ earlier");
    const saved = a.root[LAYOUT_NODE];
    const header = present(a.root[LAYOUT_NODE]().entries[0]).component;
    setLayout(a.root, function (this: typeof a.root) {
      return saved.call(this);
    });
    const foreign = layoutSlot(a.root);
    await session.command("off");
    fg.mockClear();
    bg.mockClear();
    session.tui.layoutRoot = b.root;
    expect(present(session.mounts[1]).render(40)).toStrictEqual([]);
    expect(layoutSlot(a.root)).toStrictEqual(foreign);
    expect(a.root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(b.root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(header.render(40)).toStrictEqual([]);
    expect(fg).not.toHaveBeenCalled();
    expect(bg).not.toHaveBeenCalled();
  });
});
