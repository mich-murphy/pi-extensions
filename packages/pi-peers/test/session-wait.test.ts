import { describe, expect, test, vi } from "vitest";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import { wireDelivery } from "./support/frames.js";

type Host = ReturnType<typeof memoryAdapterSession>;
type Clock = ReturnType<typeof testClock>;

describe("Peers session wait", () => {
  const events = [
    {
      name: "disconnect",
      outcome: "disconnected",
      seconds: 1,
      messages: [],
      lateDelivery: {
        tag: "not_admitted",
        messageId: "00000000000000000000000000000001",
        code: "forbidden",
      },
      trigger: async (host) => {
        host.disconnect();
        const late = host.deliver(wireDelivery(1)).outcome;
        await host.register();
        return late;
      },
    },
    {
      name: "new mail",
      outcome: "message",
      seconds: 8,
      messages: [["00000000000000000000000000000001", "bounded authored content"]],
      trigger: async (host) => {
        host.deliver(wireDelivery(1));
        return undefined;
      },
    },
    {
      name: "deadline",
      outcome: "timed_out",
      seconds: 5,
      messages: [],
      trigger: async (_host, clock) => {
        await clock.advance(1);
        return undefined;
      },
    },
    {
      name: "abort",
      outcome: "cancelled",
      seconds: 3,
      messages: [],
      trigger: async (_host, _clock, controller) => {
        controller.abort();
        return undefined;
      },
    },
  ] satisfies ReadonlyArray<{
    name: string;
    outcome: string;
    seconds: number;
    messages: ReadonlyArray<ReadonlyArray<string>>;
    lateDelivery?: unknown;
    trigger: (
      host: Host,
      clock: Clock,
      controller: AbortController,
    ) => Promise<ReturnType<Host["deliver"]>["outcome"] | undefined>;
  }>;

  test.each(events)(
    "a wait settles once on $name and cannot cancel the next wait",
    async ({ outcome, seconds, messages, trigger, lateDelivery }) => {
      const clock = testClock();
      const host = memoryAdapterSession();
      await expect(host.session.waitForMessage(1)).resolves.toBe("disconnected");
      await host.register();
      const old = new AbortController();
      await expect(host.session.waitForMessage(1, AbortSignal.abort())).resolves.toBe("cancelled");
      const waiting = host.session.waitForMessage(seconds, old.signal);
      const settled = vi.fn<(result: string) => void>();
      void waiting.then(settled);
      await expect(host.session.waitForMessage(1)).resolves.toBe("busy");
      await clock.advance(seconds * 1000 - 1);
      expect(host.session.status().waiting).toBe(true);
      expect(clock.timerCount()).toBe(1);
      expect(settled).not.toHaveBeenCalled();
      await expect(trigger(host, clock, old)).resolves.toStrictEqual(lateDelivery);
      await expect(waiting).resolves.toBe(outcome);
      expect(settled.mock.calls).toStrictEqual([[outcome]]);
      expect(host.session.status().waiting).toBe(false);
      expect(clock.timerCount()).toBe(0);
      expect(
        host.session.take(8).messages.map(({ message }) => [message.id, message.content]),
      ).toStrictEqual(messages);
      const next = host.session.waitForMessage(2);
      old.abort();
      await clock.advance(1999);
      expect(host.session.status().waiting).toBe(true);
      expect(clock.timerCount()).toBe(1);
      host.deliver(wireDelivery(2));
      await expect(next).resolves.toBe("message");
      await expect(host.session.waitForMessage(2)).resolves.toBe("message");
      expect(host.session.status().waiting).toBe(false);
      expect(clock.timerCount()).toBe(0);
      expect(
        host.session.take(8).messages.map(({ message }) => [message.id, message.content]),
      ).toStrictEqual([["00000000000000000000000000000002", "bounded authored content"]]);
    },
  );

  test("clears the waiting footer immediately on cancellation", async () => {
    testClock();
    const host = memoryAdapterSession();
    await host.register();
    const controller = new AbortController();
    const waiting = host.session.waitForMessage(3, controller.signal);
    expect(host.statuses.items.at(-1)).toContain("waiting");
    controller.abort();
    await expect(waiting).resolves.toBe("cancelled");
    expect(host.statuses.items.at(-1)).toBe("peers ✓");
  });

  test("aborting a completed wait leaves the unread delivery takeable", async () => {
    const clock = testClock();
    const host = memoryAdapterSession();
    await host.register();
    const signal = new AbortController();
    const waiting = host.session.waitForMessage(1, signal.signal);
    host.deliver(wireDelivery(1));
    await expect(waiting).resolves.toBe("message");
    signal.abort();
    expect(host.session.status()).toMatchObject({ waiting: false, inboxMessages: 1, receipts: 1 });
    expect(clock.timerCount()).toBe(0);
    expect(
      host.session.take(1).messages.map(({ message }) => [message.id, message.content]),
    ).toStrictEqual([["00000000000000000000000000000001", "bounded authored content"]]);
  });

  test("closing resolves a pending wait and refuses future waits", async () => {
    const clock = testClock();
    const host = memoryAdapterSession();
    await host.register();
    const controller = new AbortController();
    const wait = host.session.waitForMessage(6, controller.signal);
    await clock.advance(5999);
    expect(host.session.status().waiting).toBe(true);
    expect(clock.timerCount()).toBe(1);
    host.session.close();
    controller.abort();
    await expect(wait).resolves.toBe("closed");
    await expect(host.session.waitForMessage(2)).resolves.toBe("closed");
    expect(host.session.status().waiting).toBe(false);
    expect(clock.timerCount()).toBe(0);
  });
});
