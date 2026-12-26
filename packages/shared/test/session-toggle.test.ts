import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { sessionToggle } from "../session-toggle.ts";
import type { ToggleContext } from "../session-toggle.ts";

function load(sessionManager: SessionManager) {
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
      changed: (enabled, _ctx, previous) => calls.push(["changed", enabled, previous]),
      note: (enabled) => ` Note ${String(enabled)}.`,
    },
  );

  const ctx = {
    sessionManager,
    ui: { notify: (message: string) => calls.push(["notify", message]) },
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
      ["changed", false, true],
      ["save", "pi-demo-toggle", false],
      ["notify", "Demo is off for this session. Note false."],
    ]);
  });

  test("restores the newest saved setting, and starts on without one", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const first = load(session);
    first.toggle.restore(session);
    expect(first.toggle.enabled()).toBe(true);
    await first.run("off");
    await first.run("on");
    await first.run("off");

    const reloaded = load(session);
    reloaded.toggle.restore(session);
    expect(reloaded.toggle.enabled()).toBe(false);
  });

  test("ignores a setting copied from another session, so a fork starts on", () => {
    const session = SessionManager.inMemory("/repo", { id: "session-b" });
    session.appendCustomEntry("pi-demo-toggle", {
      version: 1,
      enabled: false,
      sessionId: "session-a",
    });
    const { toggle } = load(session);
    toggle.restore(session);
    expect(toggle.enabled()).toBe(true);
  });

  test("keeps an unsaved change and says so until a save works", async () => {
    const { toggle, calls, run, failSaves } = load(
      SessionManager.inMemory("/repo", { id: "session-a" }),
    );
    failSaves(true);
    await run("off");
    expect(toggle.enabled()).toBe(false);
    expect(calls.at(-1)).toStrictEqual([
      "notify",
      "Demo is off for this session. Note false. Saving it failed, so it lasts only until this session is reloaded or reopened.",
    ]);
    failSaves(false);
    await run("off");
    expect(calls.at(-1)).toStrictEqual(["notify", "Demo is off for this session. Note false."]);
  });
});
