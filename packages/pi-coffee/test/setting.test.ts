import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { registerCoffee } from "../coffee-lifecycle";
import { fakeClock, fakePi } from "./fake-pi";

function load(session: SessionManager) {
  const pi = fakePi(true, session);
  let spawned = 0;
  registerCoffee(pi.pi, {
    platform: "darwin",
    processIdCaffeinateExitsWith: 9876,
    every: fakeClock().every,
    spawnCaffeinate: () => {
      spawned += 1;

      return { onNotice: () => undefined, stop: () => undefined };
    },
  });

  return { ...pi, spawned: () => spawned };
}

describe("the saved /coffee setting", () => {
  test("keeps off after the extension is registered again on the same session", async () => {
    const session = SessionManager.inMemory("/repo", { id: "session-a" });
    const first = load(session);
    await first.emit("session_start");
    await first.command("off");
    await first.emit("session_shutdown");

    const reloaded = load(session);
    await reloaded.emit("session_start");
    await reloaded.emit("agent_start");

    expect(reloaded.spawned()).toBe(0);
    await reloaded.command("");
    expect(reloaded.notifications.at(-1)?.message).toBe("Coffee is on for this session.");
  });

  test("still applies a setting that cannot be saved, and says so", async () => {
    const pi = load(SessionManager.inMemory("/repo", { id: "session-a" }));
    await pi.emit("session_start");
    pi.failAppends(new Error("disk full"));
    await pi.command("off");
    await pi.emit("agent_start");

    expect(pi.spawned()).toBe(0);
    expect(pi.notifications.at(-1)?.message).toBe(
      "Coffee is off for this session. Saving it failed, so it lasts only until this session is reloaded or reopened.",
    );
  });
});
