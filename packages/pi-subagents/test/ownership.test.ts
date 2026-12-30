import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TEXT } from "../contract.ts";
import type { Controls } from "../view.ts";
import { answered, turn } from "./fixtures/coordinator-host.ts";
import { fixture } from "./fixtures/run-store.ts";

let f: ReturnType<typeof fixture>;
const task = { name: "A", task: "a" };
const quit = { reason: "quit" };
const reload = { reason: "reload" };
const lateSend = { to: "A", message: "LATE" };
const aborted = { error: TEXT.endedWithoutAnswer("aborted") };

function replaceSavedState() {
  writeFileSync(`${f.saved}.outside`, readFileSync(f.saved));
  renameSync(`${f.saved}.outside`, f.saved);
}

describe("parent ownership", () => {
  beforeEach(() => {
    f = fixture();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await f.close();
  });

  test("a second parent is refused until the first closes", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    const q = await f.open();
    await expect(q.call("send", { to: "A", message: "x" })).rejects.toThrow(TEXT.heldElsewhere);
    expect(f.runs).toHaveLength(1);
    await p.emit("session_shutdown", quit);
    await expect(q.call("answer", { name: "A" })).resolves.toMatchObject({ state: "failed" });
  });

  test("a parent that lost the claim cannot overwrite its successor and frees its waiters", async () => {
    const p = await f.open();
    const waiting = p.call("spawn", { ...task, wait: true });
    const child = await f.at(0);
    child.start();
    await f.crash();
    const before = readFileSync(f.saved, "utf8");
    await expect(p.call("spawn", { name: "Z", task: "z" })).rejects.toThrow(TEXT.takenOver);
    await expect(waiting).resolves.toStrictEqual(aborted);
    expect(readFileSync(f.saved, "utf8")).toBe(before);
    await vi.waitFor(() => {
      expect(child.live()).toBe(false);
    });
  });

  test("a status error while the claim is lost still stops the helpers", async () => {
    const setStatus = vi.fn<(key: string, text: string | undefined) => void>();
    const p = await f.open("startup", f.s, { setStatus });
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await turn();
    f.expire();
    setStatus.mockImplementationOnce(() => {
      throw new Error("status callback failed");
    });
    await expect(p.call("send", lateSend)).rejects.toThrow("status callback failed");
    await vi.waitFor(() => {
      expect(child.live()).toBe(false);
    });
  });

  test("a parent that lost the claim stays closed until it is reloaded", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    const q = await f.crash();
    await expect(q.call("answer", { name: "A" })).resolves.toMatchObject({ state: "failed" });
    await expect(p.call("send", lateSend)).rejects.toThrow(TEXT.takenOver);
    await vi.waitFor(() => {
      expect(child.live()).toBe(false);
    });
    await q.emit("session_shutdown", quit);
    await expect(p.call("list", {})).rejects.toThrow(TEXT.takenOver);
    await p.emit("session_shutdown", reload);
    const returned = await f.open("reload");
    await expect(returned.call("answer", { name: "A" })).resolves.toMatchObject({
      state: "failed",
    });
  });

  test("replacing the saved state from outside does not stop the helpers", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    replaceSavedState();
    await expect(p.call("send", lateSend)).resolves.toStrictEqual({ sent: true });
    expect(child.live()).toBe(true);
  });

  test("closing keeps the lock until the last helper exits", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    await p.call("spawn", { name: "B", task: "b" });
    const a = await f.at(0);
    const b = await f.at(1);
    a.hold();
    b.hold();
    replaceSavedState();
    const closed = vi.fn<() => void>();
    const closing = p.emit("session_shutdown", quit).then(closed);
    await turn();
    a.exit(TEXT.failed("child Pi did not accept the prompt"));
    a.ungate();
    await turn();
    await turn();
    const q = await f.open("resume");
    expect(closed).not.toHaveBeenCalled();
    await expect(q.call("list", {})).rejects.toThrow(TEXT.heldElsewhere);
    b.exit();
    b.ungate();
    await closing;
    await expect(q.call("list", {})).resolves.toBeDefined();
  });

  test("a helper that could not be stopped keeps the lock after its parent closes", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    vi.spyOn(child.run, "stop").mockRejectedValue(new Error("synthetic stop failure"));
    await p.emit("session_shutdown", quit);
    const q = await f.open("resume");
    await expect(q.call("list", {})).rejects.toThrow(TEXT.heldElsewhere);
    child.exit();
    await turn();
    await expect(q.call("answer", { name: "A" })).resolves.toMatchObject({ state: "failed" });
  });

  test.each([
    ["last", [1, 0]],
    ["first", [0, 1]],
  ])("two hosts reload and the owner detaches %s", async (_name, order) => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    const q = await f.open();
    await expect(q.call("list", {})).rejects.toThrow(TEXT.heldElsewhere);
    const hosts = [p, q];
    for (const index of order) {
      await hosts[index]?.emit("session_shutdown", reload);
    }
    const returned = [await f.open("reload"), await f.open("reload")];
    const states = await Promise.allSettled(
      returned.map(async (host) => host.call("answer", { name: "A" })),
    );
    expect(states.map(({ status }) => status).toSorted()).toStrictEqual(["fulfilled", "rejected"]);
    expect(states).toContainEqual({ status: "fulfilled", value: { state: "working" } });
  });

  test("a former owner that reloads last does not displace the session's new owner", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const p = await f.open();
    await p.call("spawn", task);
    await f.at(0);
    await vi.advanceTimersByTimeAsync(10);
    f.expire();
    const q = await f.open();
    await q.call("spawn", { name: "B", task: "b" });
    const child = await f.at(1);
    child.start();
    await q.emit("session_shutdown", reload);
    await p.emit("session_shutdown", reload);
    const returned = await f.open("reload");
    await expect(returned.call("answer", { name: "B" })).resolves.toStrictEqual({
      state: "working",
    });
    expect(child.live()).toBe(true);
  });

  test("a menu choice made after closing began is refused", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    child.hold();
    const opened = Promise.withResolvers<Controls>();
    vi.spyOn(await import("../view.ts"), "showSubagents").mockImplementationOnce(
      async (_ui, controls) => {
        opened.resolve(controls);
      },
    );
    await p.command();
    const controls = await opened.promise;
    const closing = p.emit("session_shutdown", quit);
    await turn();
    const before = readFileSync(f.saved, "utf8");
    await expect(controls.stopFromView(child.input.agent.conversation, true)).rejects.toThrow(
      TEXT.noSession,
    );
    expect(readFileSync(f.saved, "utf8")).toBe(before);
    child.exit();
    child.ungate();
    await closing;
  });

  test("a parent that lost the claim during a reload starts afresh", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await p.emit("session_shutdown", reload);
    f.expire();
    mkdirSync(`${f.saved}.lock`);
    child.end(answered("DONE"));
    await turn();
    await turn();
    f.expire();
    const returned = await f.open("reload");
    await expect(returned.call("answer", { name: "A" })).resolves.toStrictEqual({
      state: "idle",
      text: "DONE",
    });
  });

  test("closing after losing the claim still waits for the helpers", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    child.hold();
    await f.crash();
    await expect(p.call("send", lateSend)).rejects.toThrow(TEXT.takenOver);
    const closed = vi.fn<() => void>();
    const closing = p.emit("session_shutdown", quit).then(closed);
    await turn();
    await turn();
    expect(closed).not.toHaveBeenCalled();
    child.exit();
    child.ungate();
    await closing;
    expect(closed).toHaveBeenCalledOnce();
  });

  test("returning to a session left while the extension was unloaded reaches its helpers", async () => {
    const p = await f.open();
    await p.call("spawn", task);
    const child = await f.at(0);
    child.start();
    await p.emit("session_shutdown", reload);
    const returned = await f.open("resume");
    await expect(returned.call("answer", { name: "A" })).resolves.toMatchObject({
      state: "working",
    });
    child.end(answered("DONE"));
    await vi.waitFor(() => {
      expect(returned.reports).toHaveLength(1);
    });
    expect(f.runs).toHaveLength(1);
  });
});
