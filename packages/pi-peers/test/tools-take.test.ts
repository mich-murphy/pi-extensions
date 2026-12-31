import assert from "node:assert/strict";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { ToolResult } from "../adapter/tools.js";
import { memoryAdapterSession } from "./support/adapter-session.js";
import { testClock } from "./support/clock.js";
import {
  config,
  hexId,
  message,
  peer,
  remotePeer,
  result,
  wireDelivery,
} from "./support/frames.js";
import { toolSession } from "./support/tool-session.js";

const beta = remotePeer();
const self = peer();
const local = peer({ sessionId: "next", runtimeNonce: "d".repeat(32) });
const firstId = "1".repeat(32);
const secondId = "2".repeat(32);
const thirdId = "3".repeat(32);
const INVALID = "The arguments were rejected before anything was sent. Check them.";

type Fixture = ReturnType<typeof toolSession>;
type Deliveries = Fixture["inbox"];

function messages(output: ToolResult) {
  const value = output.details.value;
  assert("messages" in value);
  return value.messages;
}

function expectTaken(output: ToolResult, entries: unknown, text: string) {
  expect(output.isError).not.toBe(true);
  expect(output.details).toStrictEqual({ value: { messages: entries } });
  expect(output.content).toStrictEqual([{ type: "text", text }]);
}

function expectRefusal(fixture: Fixture, output: ToolResult, code: string, note: string) {
  expect(output).toStrictEqual({
    isError: true,
    details: { value: { tag: "error", code, note } },
    content: [{ type: "text", text: note }],
  });
  expect(fixture.session.send).not.toHaveBeenCalled();
  expect(fixture.client.recoverForTool).not.toHaveBeenCalled();
  expect(fixture.client.discover).not.toHaveBeenCalled();
}

function delivery(n: number, content: string, from = beta, scopeId = "team"): Deliveries[number] {
  return {
    key: `taken-${n}`,
    from,
    scopeId,
    message: message({ id: n.toString(16).repeat(32), content }),
  };
}

describe("Taking and waiting for Peers mail", () => {
  test("takes FIFO mail with reply metadata and opens a route without listing", async () => {
    const fixture = toolSession();
    fixture.client.status.mockReturnValue({ connected: false });
    expectTaken(await fixture.run("peers_take"), [], "No messages.");
    fixture.inbox.push(
      {
        ...delivery(1, "first"),
        message: message({ id: firstId, content: "first", kind: "request" }),
      },
      {
        ...delivery(2, "second"),
        message: message({
          id: secondId,
          content: "second",
          kind: "reply",
          status: "completed",
          replyTo: { sender: self, messageId: thirdId },
        }),
      },
    );
    const read = await fixture.run("peers_take");
    const from = messages(read)[0]?.from;
    expect(from).toMatch(/^s-[0-9a-f]{4}$/u);
    expectTaken(
      read,
      [
        {
          from,
          sender: beta,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          content: "first",
          kind: "request",
          format: "text",
        },
        {
          from,
          sender: beta,
          scopeId: "team",
          id: "m-2222",
          messageId: secondId,
          content: "second",
          kind: "reply",
          format: "text",
          replyTo: "m-3333",
          status: "completed",
        },
      ],
      `from ${from} on machine beta (remote) · request · id m-1111\nfirst\n\nfrom ${from} on machine beta (remote) · reply · id m-2222 · reply to m-3333 · status completed\nsecond`,
    );
    expectTaken(await fixture.run("peers_take", { waitSeconds: 0 }), [], "No messages.");
    expect(fixture.client.recoverForTool).not.toHaveBeenCalled();
    expect(fixture.client.discover).not.toHaveBeenCalled();
    expect(fixture.session.waitForMessage).not.toHaveBeenCalled();
    const sent = await fixture.run("peers_send", { to: from, kind: "update", content: "got it" });
    const value = sent.details.value;
    assert("outcome" in value);
    expect(value.outcome.tag).toBe("admitted");
    expect(fixture.session.send).toHaveBeenCalledExactlyOnceWith(
      beta,
      "team",
      {
        id: value.messageId,
        kind: "update",
        format: "markdown",
        content: "got it",
      },
      undefined,
      expect.any(Number),
    );
    expect(fixture.client.discover).not.toHaveBeenCalled();
  });

  test.each([
    [undefined, 4],
    [1, 1],
    [7, 7],
    [8, 8],
  ] as const)(
    "takes a limit of %s (effective %i) without losing the remainder",
    async (limit, count) => {
      const fixture = toolSession();
      fixture.client.status.mockReturnValue({ connected: false });
      fixture.inbox.push(
        ...Array.from({ length: 9 }, (_, index) => delivery(index + 1, `row ${index + 1}`)),
      );
      const expected = [
        "row 1",
        "row 2",
        "row 3",
        "row 4",
        "row 5",
        "row 6",
        "row 7",
        "row 8",
        "row 9",
      ];
      const first = await fixture.run("peers_take", { limit });
      const second = await fixture.run("peers_take", { limit: 8 });
      expect(messages(first).map((entry) => entry.content)).toStrictEqual(expected.slice(0, count));
      expect(messages(second).map((entry) => entry.content)).toStrictEqual(expected.slice(count));
      expectTaken(await fixture.run("peers_take"), [], "No messages.");
      expect(fixture.session.take.mock.calls).toStrictEqual([[count], [8], [4]]);
    },
  );

  test.each([
    { limit: 0 },
    { limit: 1.5 },
    { limit: 9 },
    { waitSeconds: -1 },
    { waitSeconds: 0.5 },
    { waitSeconds: 301 },
  ])("refuses invalid take arguments %j before consuming mail", async (args) => {
    const fixture = toolSession();
    fixture.inbox.push(delivery(1, "untouched"));
    expectRefusal(fixture, await fixture.run("peers_take", args), "invalid_input", INVALID);
    expect(fixture.session.take).not.toHaveBeenCalled();
    expect(fixture.session.waitForMessage).not.toHaveBeenCalled();
    expect(fixture.inbox).toHaveLength(1);
  });

  test.each([
    [
      "makes terminal and bidi reordering controls visible",
      "peer data\n\u001b[2Jstart\u202eend\u009b",
      "peer data\n\\u001b[2Jstart\\u202eend\\u009b",
    ],
    [
      "shows ordinary direction marks as sent",
      "שלום!\u200f ok a\u200eb م\u061c1",
      "שלום!\u200f ok a\u200eb م\u061c1",
    ],
  ])("%s and preserves the taken body in details", async (_label, content, shown) => {
    const fixture = toolSession();
    fixture.inbox.push(delivery(1, content, local));
    const output = await fixture.run("peers_take");
    const from = messages(output)[0]?.from;
    expectTaken(
      output,
      [
        {
          from,
          sender: local,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "update",
          format: "text",
          content,
        },
      ],
      `from ${from} · update · id m-1111\n${shown}`,
    );
  });

  test("discovers eligible sender labels in one batch, caches exact runtimes, and records the send label", async () => {
    const fixture = toolSession({
      config: config({
        scopeIds: ["team", "other"],
        policies: [
          { machineId: "alpha", scopeId: "team", permissions: ["discover", "push"] },
          { machineId: "alpha", scopeId: "other", permissions: ["push"] },
        ],
      }),
    });
    const newRuntime = { ...beta, runtimeNonce: "c".repeat(32) };
    const secret = { ...local, sessionId: "hidden" };
    fixture.client.discover.mockResolvedValueOnce(
      result("discover", hexId(1), {
        tag: "ok",
        value: {
          watching: false,
          peers: [
            { peer: local, label: "feat-model-routing", scopeIds: ["team"] },
            { peer: beta, label: "fix-auth", scopeIds: ["other"] },
            { peer: secret, label: "secret-other", scopeIds: ["other"] },
          ],
        },
      }),
    );
    fixture.inbox.push(
      {
        ...delivery(1, "local check", local),
        message: message({ id: firstId, kind: "request", content: "local check" }),
      },
      delivery(2, "remote check", beta, "other"),
      delivery(4, "not disclosed", secret, "other"),
    );
    const output = await fixture.run("peers_take");
    const [near, far, hidden] = messages(output);
    expectTaken(
      output,
      [
        {
          from: near?.from,
          fromLabel: "feat-model-routing",
          sender: local,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "request",
          format: "text",
          content: "local check",
        },
        {
          from: far?.from,
          fromLabel: "fix-auth",
          sender: beta,
          scopeId: "other",
          id: "m-2222",
          messageId: secondId,
          kind: "update",
          format: "text",
          content: "remote check",
        },
        {
          from: hidden?.from,
          sender: secret,
          scopeId: "other",
          id: "m-4444",
          messageId: "4".repeat(32),
          kind: "update",
          format: "text",
          content: "not disclosed",
        },
      ],
      `from ${near?.from} · label: feat-model-routing · request · id m-1111\nlocal check\n\nfrom ${far?.from} on machine beta (remote) · label: fix-auth · update · id m-2222\nremote check\n\nfrom ${hidden?.from} · update · id m-4444\nnot disclosed`,
    );
    expect(fixture.client.discover).toHaveBeenCalledExactlyOnceWith(
      ["team", "other"],
      expect.any(AbortSignal),
    );
    fixture.inbox.push(delivery(3, "cached", local));
    const cached = await fixture.run("peers_take");
    expectTaken(
      cached,
      [
        {
          from: near?.from,
          fromLabel: "feat-model-routing",
          sender: local,
          scopeId: "team",
          id: "m-3333",
          messageId: thirdId,
          kind: "update",
          format: "text",
          content: "cached",
        },
      ],
      `from ${near?.from} · label: feat-model-routing · update · id m-3333\ncached`,
    );
    const sent = await fixture.run("peers_send", { to: far?.from, kind: "update", content: "ack" });
    expect(sent.details.value).toMatchObject({
      to: far?.from,
      toLabel: "fix-auth",
      outcome: { tag: "admitted" },
    });
    expect(fixture.client.discover).toHaveBeenCalledOnce();
    fixture.inbox.push(delivery(5, "new runtime", newRuntime, "other"));
    const unseen = await fixture.run("peers_take");
    const next = messages(unseen)[0]?.from;
    expectTaken(
      unseen,
      [
        {
          from: next,
          sender: newRuntime,
          scopeId: "other",
          id: "m-5555",
          messageId: "5".repeat(32),
          kind: "update",
          format: "text",
          content: "new runtime",
        },
      ],
      `from ${next} on machine beta (remote) · update · id m-5555\nnew runtime`,
    );
    expect(fixture.client.discover).toHaveBeenNthCalledWith(2, ["other"], expect.any(AbortSignal));
  });

  test("populates the label cache from an eligible explicit list", async () => {
    const fixture = toolSession();
    fixture.client.discover.mockResolvedValueOnce(
      result("discover", hexId(1), {
        tag: "ok",
        value: {
          watching: false,
          peers: [{ peer: beta, label: "  review  ", scopeIds: ["team"] }],
        },
      }),
    );
    await fixture.run("peers_list");
    fixture.inbox.push(delivery(1, "already cached"));
    const read = await fixture.run("peers_take");
    const from = messages(read)[0]?.from;
    expectTaken(
      read,
      [
        {
          from,
          fromLabel: "review",
          sender: beta,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "update",
          format: "text",
          content: "already cached",
        },
      ],
      `from ${from} on machine beta (remote) · label: review · update · id m-1111\nalready cached`,
    );
    expect(fixture.client.discover).toHaveBeenCalledOnce();
  });

  test("takes offline and skips discovery for empty inboxes and no eligible effective scopes", async () => {
    const fixture = toolSession();
    expectTaken(await fixture.run("peers_take"), [], "No messages.");
    fixture.client.status.mockReturnValueOnce({ connected: false });
    fixture.inbox.push(delivery(1, "offline", local));
    const output = await fixture.run("peers_take");
    const from = messages(output)[0]?.from;
    expectTaken(
      output,
      [
        {
          from,
          sender: local,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "update",
          format: "text",
          content: "offline",
        },
      ],
      `from ${from} · update · id m-1111\noffline`,
    );
    fixture.inbox.push(delivery(2, "unjoined", local, "other"));
    const unjoined = await fixture.run("peers_take");
    expectTaken(
      unjoined,
      [
        {
          from,
          sender: local,
          scopeId: "other",
          id: "m-2222",
          messageId: secondId,
          kind: "update",
          format: "text",
          content: "unjoined",
        },
      ],
      `from ${from} · update · id m-2222\nunjoined`,
    );
    expect(fixture.client.recoverForTool).not.toHaveBeenCalled();
    expect(fixture.client.discover).not.toHaveBeenCalled();
  });

  test.each([
    [
      "thrown error",
      async () => {
        throw new Error("gateway failed");
      },
    ],
    [
      "gateway refusal",
      async () => result("discover", hexId(1), { tag: "error", code: "forbidden" }),
    ],
    ["wrong operation", async () => result("ping", hexId(1), { tag: "ok", value: {} })],
  ] as const)(
    "returns already-taken mail after label discovery ends with %s",
    async (_case, discover) => {
      const fixture = toolSession();
      fixture.client.discover.mockImplementationOnce(discover);
      fixture.inbox.push(delivery(2, "still returned", local));
      const read = await fixture.run("peers_take");
      const from = messages(read)[0]?.from;
      expectTaken(
        read,
        [
          {
            from,
            sender: local,
            scopeId: "team",
            id: "m-2222",
            messageId: secondId,
            kind: "update",
            format: "text",
            content: "still returned",
          },
        ],
        `from ${from} · update · id m-2222\nstill returned`,
      );
      expect(fixture.client.discover).toHaveBeenCalledExactlyOnceWith(
        ["team"],
        expect.any(AbortSignal),
      );
      expect(fixture.client.recoverForTool).not.toHaveBeenCalled();
      expectTaken(await fixture.run("peers_take"), [], "No messages.");
    },
  );

  test.each(["timeout", "caller abort"])(
    "returns already-taken mail on label lookup %s",
    async (cause) => {
      const clock = testClock();
      const fakeTimeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((milliseconds) => {
        const controller = new AbortController();
        const cleanup = new AbortController();
        onTestFinished(() => {
          cleanup.abort();
        });
        void clock.delay(milliseconds, cleanup.signal).then(
          () => {
            controller.abort();
            return undefined;
          },
          () => undefined,
        );
        return controller.signal;
      });
      onTestFinished(() => {
        fakeTimeout.mockRestore();
      });
      const fixture = toolSession();
      const caller = new AbortController();
      const started = Promise.withResolvers<AbortSignal>();
      fixture.client.discover.mockImplementationOnce(
        async (_scopes, signal) =>
          new Promise((_resolve, reject) => {
            assert(signal);
            signal.addEventListener(
              "abort",
              () => {
                reject(new Error("Lookup stopped", { cause: signal.reason }));
              },
              { once: true },
            );
            started.resolve(signal);
          }),
      );
      fixture.inbox.push(delivery(2, "still returned", local));
      const reading = fixture.run("peers_take", {}, caller.signal);
      const lookup = await started.promise;
      expect(fakeTimeout).toHaveBeenCalledExactlyOnceWith(1000);
      await clock.advance(999);
      expect(lookup.aborted).toBe(false);
      const trigger = new Map<string, () => Promise<void>>([
        [
          "timeout",
          async () => {
            await clock.advance(1);
          },
        ],
        [
          "caller abort",
          async () => {
            caller.abort("caller stopped");
          },
        ],
      ]);
      const stop = trigger.get(cause);
      assert(stop);
      await stop();
      expect(lookup.aborted).toBe(true);
      const read = await reading;
      const from = messages(read)[0]?.from;
      expectTaken(
        read,
        [
          {
            from,
            sender: local,
            scopeId: "team",
            id: "m-2222",
            messageId: secondId,
            kind: "update",
            format: "text",
            content: "still returned",
          },
        ],
        `from ${from} · update · id m-2222\nstill returned`,
      );
    },
  );

  test.each([
    [{ maxWaitSeconds: 60 }, 300, 60],
    [{ maxWaitSeconds: 60 }, 60, 60],
    [{ maxWaitSeconds: 60 }, 59, 59],
    [{}, 300, 300],
    [{}, 299, 299],
    [{}, 1, 1],
  ] as const)(
    "with config %j waits %i requested seconds for an effective %i seconds",
    async (configuration, waitSeconds, effective) => {
      const fixture = toolSession({
        config: config(configuration),
      });
      const signal = new AbortController().signal;
      expectTaken(
        await fixture.run("peers_take", { waitSeconds }, signal),
        [],
        `No messages arrived within ${effective} seconds.`,
      );
      expect(fixture.session.waitForMessage).toHaveBeenCalledExactlyOnceWith(effective, signal);
      expect(fixture.client.recoverForTool).not.toHaveBeenCalled();
      expect(fixture.client.discover).not.toHaveBeenCalled();
    },
  );

  test("takes a message that arrives during wait instead of returning timeout", async () => {
    const fixture = toolSession();
    fixture.session.waitForMessage.mockImplementationOnce(async () => {
      fixture.inbox.push(delivery(1, "done"));
      return "message";
    });
    const read = await fixture.run("peers_take", { waitSeconds: 30 });
    const from = messages(read)[0]?.from;
    expectTaken(
      read,
      [
        {
          from,
          sender: beta,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "update",
          format: "text",
          content: "done",
        },
      ],
      `from ${from} on machine beta (remote) · update · id m-1111\ndone`,
    );
    expect(fixture.session.waitForMessage).toHaveBeenCalledExactlyOnceWith(30, undefined);
  });

  test("returns an already queued message without arming a wait timer", async () => {
    const clock = testClock();
    const fixture = memoryAdapterSession();
    await fixture.register();
    fixture.deliver(wireDelivery(1, { message: message({ id: firstId, content: "done" }) }));
    const output = await fixture.run("peers_take", { waitSeconds: 30 });
    const from = messages(output)[0]?.from;
    expectTaken(
      output,
      [
        {
          from,
          sender: beta,
          scopeId: "team",
          id: "m-1111",
          messageId: firstId,
          kind: "update",
          format: "text",
          content: "done",
        },
      ],
      `from ${from} on machine beta (remote) · update · id m-1111\ndone`,
    );
    expect(clock.timerCount()).toBe(0);
  });

  test.each([
    ["busy", "overloaded", "Another peers_take is already waiting; wait for it instead."],
    [
      "disconnected",
      "unavailable",
      "Peers is disconnected, so no message can arrive. Ask the user to run `/peers status`.",
    ],
    ["cancelled", "cancelled", "The wait was cancelled."],
    ["closed", "cancelled", "Peers stopped in this session while waiting."],
  ] as const)(
    "maps %s wait to its exact refusal without taking or sending",
    async (outcome, code, note) => {
      const fixture = toolSession();
      fixture.session.waitForMessage.mockResolvedValueOnce(outcome);
      expectRefusal(fixture, await fixture.run("peers_take", { waitSeconds: 30 }), code, note);
      expect(fixture.session.waitForMessage).toHaveBeenCalledExactlyOnceWith(30, undefined);
      expect(fixture.session.take).not.toHaveBeenCalled();
    },
  );
});
