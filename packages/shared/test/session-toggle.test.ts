import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { sessionToggle } from "../session-toggle.ts";
import type { ToggleContext } from "../session-toggle.ts";

function load(sessionManager: SessionManager, startsOn?: boolean) {
  const calls: Array<ReadonlyArray<unknown>> = [];
  let failing = false;

  const toggle = sessionToggle<ToggleContext>(
    {
      appendEntry: (customType, data) => {
        calls.push(["save", customType, data.enabled]);

        if (failing) {
          throw new Error("disk full");
        }

        sessionManager.appendCustomEntry(customType, data);
      },
    },
    {
      name: "demo",
      label: "Demo",
      description: "Turn demo on or off",
      ...(startsOn === undefined ? null : { startsOn }),
      changed: (enabled) => calls.push(["changed", enabled]),
      note: (enabled) => {
        calls.push(["note", enabled]);

        return ` Note ${String(enabled)}.`;
      },
    },
  );

  const ctx = {
    sessionManager,
    ui: { notify: (message: string, level: string) => calls.push(["notify", message, level]) },
  };

  return {
    toggle,
    calls,
    run: async (args: string) => toggle.command.handler(args, ctx),
    failSaves: (value: boolean) => {
      failing = value;
    },
  };
}

describe("sessionToggle", () => {
  test("applies a change before saving it, then confirms", async () => {
    const { calls, run } = load(SessionManager.inMemory("/repo", { id: "session-a" }));
    await run("off");
    expect(calls).toStrictEqual([
      ["changed", false],
      ["save", "pi-demo-toggle", false],
      ["note", false],
      ["notify", "Demo is off for this session. Note false.", "info"],
    ]);
  });

  test("restores the newest saved setting, and starts on without one", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const first = load(session);
    expect(first.toggle.enabled(session)).toBe(true);
    await first.run("on");
    await first.run("off");

    const reloaded = load(session);
    expect(reloaded.toggle.enabled(session)).toBe(false);
  });

  test("starts off when asked to, until the user turns it on", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const { toggle, run } = load(session, false);
    expect(toggle.enabled(session)).toBe(false);
    await run("");
    expect(toggle.enabled(session)).toBe(true);
    expect(load(session, false).toggle.enabled(session)).toBe(true);
  });

  test("a bare command starts from the saved setting", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    await load(session).run("off");
    const reloaded = load(session);
    await reloaded.run("");
    expect(reloaded.calls[0]).toStrictEqual(["changed", true]);
  });

  test("ignores a setting copied from another session, so a fork starts on", () => {
    const session = SessionManager.inMemory("/repo", { id: "session-b" });
    session.appendCustomEntry("pi-demo-toggle", {
      version: 1,
      enabled: false,
      sessionId: "session-a",
    });
    const { toggle } = load(session);
    expect(toggle.enabled(session)).toBe(true);
  });

  test("keeps an unsaved change and says so until a save works", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const { toggle, calls, run, failSaves } = load(session);
    failSaves(true);
    await run("off");
    expect(toggle.enabled(session)).toBe(false);
    expect(calls.at(-1)).toStrictEqual([
      "notify",
      "Demo is off for this session. Note false. Saving it failed, so it lasts only until this session is reloaded or reopened.",
      "warning",
    ]);
    failSaves(false);
    await run("off");
    expect(calls.at(-1)).toStrictEqual([
      "notify",
      "Demo is off for this session. Note false.",
      "info",
    ]);
    expect(load(session).toggle.enabled(session)).toBe(false);
  });
});
