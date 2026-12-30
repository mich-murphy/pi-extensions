import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEXT } from "../contract.ts";
import type { Controls } from "../view.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;

type Parent = Awaited<ReturnType<typeof f.open>>;

async function fromMenu(p: Parent, action: (controls: Controls) => void) {
  const menu = vi
    .spyOn(await import("../view.ts"), "showSubagents")
    .mockImplementationOnce(async (_ui, controls) => {
      action(controls);
    });
  try {
    await p.command();
  } finally {
    menu.mockRestore();
  }
}

async function restore(p: Parent, conversation: string) {
  return fromMenu(p, (controls) => {
    controls.restoreFromView(conversation);
  });
}

async function messageFromMenu(p: Parent, conversation: string) {
  return fromMenu(p, (controls) => {
    controls.sendFromView(conversation, "FROM MENU");
  });
}

async function send(p: Parent) {
  await p.call("send", { to: "A", message: "FROM TOOL" });
}

async function rearchive(p: Parent, conversation: string, action: typeof restore) {
  await action(p, conversation);
  await p.call("stop", { name: "A", archive: true });
}

describe("archive cutoff", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => f.close());

  test.each([
    ["two archived helpers", async () => undefined, 1],
    [
      "the older one was restored from the menu",
      async (p: Parent, id: string) => rearchive(p, id, restore),
      0,
    ],
    [
      "the older one received a message from the menu",
      async (p: Parent, id: string) => rearchive(p, id, messageFromMenu),
      0,
    ],
  ] as const)(
    "send after reopening reaches the last name holder when %s",
    async (_scenario, act, expectedIndex) => {
      const p = await f.open();
      await p.call("spawn", { name: "A", task: "OLDER" });
      const older = await f.at(0);
      older.start();
      await p.call("stop", { name: "A", archive: true });
      await p.call("spawn", { name: "A", task: "NEWER" });
      const newer = await f.at(1);
      newer.start();
      await p.call("stop", { name: "A", archive: true });
      const expected = await f.at(expectedIndex);
      await act(p, older.input.agent.conversation);
      await p.emit("session_shutdown", { reason: "quit" });
      const reopened = await f.open("resume");
      const before = f.runs.length;
      await reopened.call("send", { to: "A", message: "CONTINUE" });
      const next = await f.at(before);
      expect(next.input.agent.conversation).toBe(expected.input.agent.conversation);
    },
  );

  test.each([
    [
      "Restore",
      restore,
      async (p: Parent, id: string) => {
        await restore(p, id);
        return p.notifications.at(-1);
      },
    ],
    [
      "menu Message",
      messageFromMenu,
      async (p: Parent, id: string) => {
        await messageFromMenu(p, id);
        return p.notifications.at(-1);
      },
    ],
    ["tool send", send, async (p: Parent) => send(p).catch(String)],
  ] as const)(
    "%s reorders and restores in one save, or changes nothing when it fails",
    async (_kind, act, fail) => {
      const p = await f.open();
      await p.call("spawn", { name: "A", task: "a" });
      const a = await f.at(0);
      a.start();
      await p.call("stop", { name: "A", archive: true });
      await p.call("spawn", { name: "B", task: "b" });
      const b = await f.at(1);
      b.start();
      await p.call("stop", { name: "B", archive: true });
      const before = f.read();
      const id = a.input.agent.conversation;
      f.failSaves(() => true);
      await expect(fail(p, id)).resolves.toContain("ENOSPC");
      expect(f.read()).toStrictEqual(before);
      await expect(p.call("list", { archived: true })).resolves.toMatchObject({
        agents: [
          { name: "A", archived: true },
          { name: "B", archived: true },
        ],
      });
      expect(f.runs).toHaveLength(2);
      const writes = vi.fn<(content: string) => boolean>(() => false);
      f.failSaves(writes);
      await act(p, id);
      expect(writes).toHaveBeenCalledOnce();
      await expect(p.call("list", { archived: true })).resolves.toMatchObject({
        agents: [
          { name: "B", archived: true },
          { name: "A", archived: false },
        ],
      });
    },
  );

  test("archive then restore withdraws only what existed at archive", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.start();
    await parent.call("send", { to: "A", message: "WITHDRAWN" });
    a.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await vi.waitFor(() => {
      expect(f.read().agents[0]?.archived).toBe(true);
    });
    await parent.call("send", { to: "A", message: "FRESH" });
    a.ungate();
    await stopping;
    const resumed = await f.at(1);
    expect(resumed.input.first).toContain("FRESH");
    expect(JSON.stringify(f.read())).not.toContain("WITHDRAWN");
  });

  test("withdrawing an unread once task does not archive a restored run", async () => {
    const parent = await f.open();
    const once = parent.call("spawn", { name: "A", task: "old once", once: true });
    const old = await f.at(0);
    old.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await vi.waitFor(() => {
      expect(f.read().agents[0]?.archived).toBe(true);
    });
    await parent.call("send", { to: "A", message: "after restore" });
    old.ungate();
    await stopping;
    await expect(once).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    const resumed = await f.at(1);
    expect(resumed.input.first).toContain("after restore");
    expect(f.read().agents[0]?.archived).toBe(false);
  });

  test("restoring after explicit Archive wins even when the one-shot was taken", async () => {
    const parent = await f.open();
    const once = parent.call("spawn", { name: "A", task: "old once", once: true });
    const old = await f.at(0);
    old.start();
    old.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await vi.waitFor(() => {
      expect(f.read().agents[0]?.archived).toBe(true);
    });
    await parent.call("send", { to: "A", message: "AFTER RESTORE" });
    old.end({ state: "answered", text: "TAKEN BEFORE ARCHIVE" });
    old.ungate();
    await stopping;
    await expect(once).resolves.toStrictEqual({ text: "TAKEN BEFORE ARCHIVE" });
    const resumed = await f.at(1);
    expect(resumed.input.first).toContain("AFTER RESTORE");
    expect(f.read().agents[0]?.archived).toBe(false);
  });

  test("a crash after archive does not report the withdrawn steer", async () => {
    const parent = await f.open();
    await parent.call("spawn", { name: "A", task: "a" });
    const a = await f.at(0);
    a.start();
    await parent.call("send", { to: "A", message: "WITHDRAWN" });
    a.hold();
    const stopping = parent.call("stop", { name: "A", archive: true });
    await vi.waitFor(() => {
      expect(f.read().agents[0]?.archived).toBe(true);
    });
    const reopened = await f.crash();
    expect(reopened.reports).toStrictEqual([]);
    expect(f.read().messages).toStrictEqual([]);
    a.ungate();
    await stopping;
  });
});
