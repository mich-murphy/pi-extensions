import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { childSessions } from "../child-session.ts";
import type { StartChild } from "../contract.ts";
import { TEXT } from "../contract.ts";
import { host, state } from "./fixtures/coordinator-host.ts";
import { transcriptChildren } from "./fixtures/transcript-child.ts";

let dir: string;
const quitting = { reason: "quit" };
const startup = { reason: "startup" };
const idle = { state: "answered", text: "finished" } as const;
const stopped = { state: "stopped", text: TEXT.userStopped } as const;

async function setup() {
  const s = { ...state("ordinary-stop"), file: join(dir, "parent.jsonl") };
  const { start, runs } = transcriptChildren();
  const stopping = Promise.withResolvers<undefined>();
  const exit = Promise.withResolvers<undefined>();
  const gated: StartChild = (input) => {
    const child = start(input);
    return {
      ...child,
      async stop() {
        stopping.resolve(undefined);
        await exit.promise;
        await child.stop();
      },
    };
  };
  const parent = await host(s, { start: gated, sessions: childSessions });
  await parent.emit("session_start", startup);
  return {
    parent,
    s,
    start,
    runs,
    stopping: stopping.promise,
    exit: () => {
      exit.resolve(undefined);
    },
  };
}

describe("ordinary stop", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "subagents-stop-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("an unread first task waits for another message instead of restarting", async () => {
    const { parent, runs, exit } = await setup();
    exit();
    await parent.call("spawn", { name: "A", task: "first task" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(1);
    });
    await parent.call("stop", { name: "A" });
    await expect(parent.call("answer", { name: "A" })).resolves.toStrictEqual(stopped);
    await expect(parent.call("list", {})).resolves.toMatchObject({
      agents: [{ state: "stopped" }],
    });
    expect(runs).toHaveLength(1);
    expect(parent.statuses.at(-1)).toBe("Subagents · 0 running · 0 failed · 1 inactive");

    await parent.call("send", { to: "A", message: "new task" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
    runs[1]?.start();
    runs[1]?.take();
    expect(runs[1]?.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
      "first task",
      "new task",
    ]);
    runs[1]?.end(idle);
    await parent.emit("session_shutdown", quitting);
  });

  test("a once task archives only after its held first task is answered", async () => {
    const { parent, runs, exit } = await setup();
    exit();
    const waited = vi.fn<(answer: unknown) => void>();
    const answer = parent.call("spawn", { name: "A", task: "once task", once: true });
    const observed = answer.then(waited);
    try {
      await vi.waitFor(() => {
        expect(runs).toHaveLength(1);
      });
      await parent.call("stop", { name: "A" });
      await expect(parent.call("list", {})).resolves.toMatchObject({
        agents: [{ name: "A", state: "stopped" }],
      });
      await expect(parent.call("answer", { name: "A" })).resolves.toStrictEqual(stopped);
      expect(waited).not.toHaveBeenCalled();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.taken.flat()).toStrictEqual([]);

      await parent.call("send", { to: "A", message: "wake" });
      await vi.waitFor(() => {
        expect(runs).toHaveLength(2);
      });
      await expect(parent.call("list", {})).resolves.toMatchObject({
        agents: [{ name: "A", state: "working" }],
      });
      const resumed = runs[1];
      expect.assert(resumed !== undefined);
      resumed.start();
      resumed.take();
      expect(resumed.taken.flat().map((text) => text.split("\n").at(-1))).toStrictEqual([
        "once task",
        "wake",
      ]);
      resumed.end(idle);
      await expect(answer).resolves.toStrictEqual({ text: "finished" });
      await expect(parent.call("list", {})).resolves.toMatchObject({ agents: [] });
      await expect(parent.call("list", { archived: true })).resolves.toMatchObject({
        agents: [{ name: "A" }],
      });
    } finally {
      await parent.emit("session_shutdown", quitting);
      await observed;
    }
  });

  test("unread steers stay held, in order, and their waiting caller stays pending", async () => {
    const { parent, runs, exit } = await setup();
    exit();
    await parent.call("spawn", { name: "A", task: "first" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(1);
    });
    runs[0]?.start();
    const waited = vi.fn<(answer: unknown) => void>();
    const answer = parent.call("send", { to: "A", message: "second", wait: true }).then(waited);
    await parent.call("send", { to: "A", message: "third" });
    await parent.call("stop", { name: "A" });
    await expect(parent.call("answer", { name: "A" })).resolves.toStrictEqual(stopped);
    expect(waited).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);

    await parent.call("send", { to: "A", message: "fourth" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
    runs[1]?.start();
    runs[1]?.take();
    expect(runs[1]?.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
      "second",
      "third",
      "fourth",
    ]);
    runs[1]?.end(idle);
    await answer;
    expect(waited).toHaveBeenCalledExactlyOnceWith({ text: "finished" });
    await parent.emit("session_shutdown", quitting);
  });

  test("a send after the stop save starts only after the old process exits", async () => {
    const { parent, runs, stopping, exit } = await setup();
    await parent.call("spawn", { name: "A", task: "old" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(1);
    });
    const stop = parent.call("stop", { name: "A" });
    await stopping;
    await parent.call("send", { to: "A", message: "new" });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.held).toStrictEqual([]);
    exit();
    await stop;
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
    runs[1]?.start();
    runs[1]?.take();
    expect(runs[1]?.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual(["old", "new"]);
    runs[1]?.end(idle);
    await parent.emit("session_shutdown", quitting);
  });

  test("closing cancels the waiter but preserves its task through two reopenings", async () => {
    const { parent, s, start, runs, exit } = await setup();
    exit();
    const answer = parent.call("spawn", { name: "A", task: "held", wait: true });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(1);
    });
    await parent.call("stop", { name: "A" });
    await parent.emit("session_shutdown", quitting);
    await expect(answer).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    const first = await host(s, { start, sessions: childSessions });
    await first.emit("session_start", { reason: "resume" });
    await first.emit("session_shutdown", quitting);
    const resumed = await host(s, { start, sessions: childSessions });
    await resumed.emit("session_start", { reason: "resume" });
    expect(runs).toHaveLength(1);
    await expect(resumed.call("answer", { name: "A" })).resolves.toStrictEqual(stopped);
    await resumed.call("send", { to: "A", message: "new" });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(2);
    });
    runs[1]?.start();
    runs[1]?.take();
    expect(runs[1]?.taken[0]?.map((text) => text.split("\n").at(-1))).toStrictEqual([
      "held",
      "new",
    ]);
    runs[1]?.end(idle);
    await vi.waitFor(() => {
      expect(resumed.reports.map(({ message }) => message.content)).toStrictEqual([
        expect.stringContaining("finished"),
      ]);
    });
    await resumed.emit("session_shutdown", quitting);
  });

  test("a held schema one-shot archives after two reopenings without reporting its reply", async () => {
    const { parent, s, start, runs, exit } = await setup();
    exit();
    const answer = parent.call("spawn", {
      name: "A",
      task: "held",
      once: true,
      schema: { type: "object" },
    });
    await vi.waitFor(() => {
      expect(runs).toHaveLength(1);
    });
    await parent.call("stop", { name: "A" });
    await parent.emit("session_shutdown", quitting);
    await expect(answer).resolves.toStrictEqual({ error: TEXT.endedWithoutAnswer("aborted") });
    const first = await host(s, { start, sessions: childSessions });
    await first.emit("session_start", { reason: "resume" });
    await first.emit("session_shutdown", quitting);
    const resumed = await host(s, { start, sessions: childSessions });
    await resumed.emit("session_start", { reason: "resume" });
    expect(runs).toHaveLength(1);
    try {
      await resumed.call("send", { to: "A", message: "wake" });
      await vi.waitFor(() => {
        expect(runs).toHaveLength(2);
      });
      const run = runs[1];
      expect.assert(run !== undefined);
      run.start();
      run.take();
      run.end({ state: "answered", text: TEXT.noClosingMessage, reply: { value: 9 } });
      await vi.waitFor(() => {
        expect(resumed.reports).toHaveLength(1);
      });
      expect({
        askReply: run.input.bootstrap.askReply,
        reports: resumed.reports.map(({ message }) => message.content.split("\n").at(-1)),
        list: await resumed.call("list", {}),
      }).toMatchObject({
        askReply: true,
        reports: [TEXT.noClosingMessage],
        list: { agents: [] },
      });
    } finally {
      await resumed.emit("session_shutdown", quitting);
    }
  });
});
