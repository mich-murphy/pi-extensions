import assert from "node:assert/strict";
import { generators } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { sendWithRetries } from "../adapter/send.js";
import type { SendOutcome } from "../adapter/send.js";
import { ConnectionFailureError } from "../adapter/transport.js";
import type { Connection, Reply } from "../adapter/transport.js";
import type { Message } from "../protocol/schema.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";

const scenarioNames = [
  "lost then refused",
  "miss then refused",
  "lost then admitted",
  "backoff cannot fit",
  "cancel after write",
  "three losses",
] as const;

type Scenario = (typeof scenarioNames)[number];

const scenarios = {
  "lost then refused": { steps: ["lost", "miss", "refused"], tag: "unknown", code: "unavailable" },
  "miss then refused": { steps: ["miss", "refused"], tag: "not_admitted", code: "forbidden" },
  "lost then admitted": { steps: ["lost", "admitted"], tag: "admitted", code: undefined },
  "backoff cannot fit": { steps: ["lost"], tag: "unknown", code: "unavailable" },
  "cancel after write": { steps: ["cancel"], tag: "unknown", code: "cancelled" },
  "three losses": { steps: ["lost", "lost", "lost"], tag: "unknown", code: "unavailable" },
} as const;

type Step = (typeof scenarios)[Scenario]["steps"][number];

function drawSend(tc: TestCase) {
  const scenario = tc.draw(generators.sampledFrom(scenarioNames));
  const elapsed = tc.draw(generators.integers({ minValue: 1, maxValue: 90 }));
  const payload = tc.draw(generators.integers({ minValue: 1, maxValue: 99_999 }));
  const format = tc.draw(generators.sampledFrom(["text", "markdown"] as const));
  const scope = tc.draw(generators.sampledFrom(["team", "other"]));
  const route = wireDelivery(payload);
  const message: Message = {
    ...route.message,
    format,
    content: `🪁 report ${payload}\nwith \\ and "`,
    status: "in_progress",
    replyTo: { sender: route.from, messageId: wireDelivery(payload + 1).message.id },
  };
  const to = { ...route.from, sessionId: `sender-${payload}` };
  tc.note(JSON.stringify({ scenario, elapsed, scope, to, message }));
  return { scenario, elapsed, scope, to, message };
}

function sendReply(rid: string, outcome: SendOutcome): Reply {
  return { v: 2, op: "result", rid, forOp: "send", outcome };
}

function respond(rid: string, messageId: string, step: Step, abort: AbortController): Reply {
  if (step === "admitted") {
    return sendReply(rid, { tag: "admitted", messageId, correlation: "none", durable: false });
  }
  if (step === "refused") {
    return sendReply(rid, { tag: "not_admitted", messageId, code: "forbidden" });
  }
  if (step === "cancel") {
    abort.abort();
    throw new ConnectionFailureError("cancelled", true);
  }
  throw new ConnectionFailureError("unavailable", step === "lost");
}

function transport(request: Connection["request"]): Connection {
  return { request, close: () => undefined, pendingCount: () => 0 };
}

function script(input: ReturnType<typeof drawSend>, abort: AbortController) {
  const calls: Array<{ rid: string; deadline: number; at: number }> = [];
  let now = 1000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const jitter = vi.spyOn(Math, "random").mockReturnValue(0);
  const run = async () =>
    sendWithRetries({
      sender: wireDelivery(0).to,
      recipient: input.to,
      scopeId: input.scope,
      message: input.message,
      signal: abort.signal,
      delay: async (milliseconds) => {
        now += milliseconds;
      },
      request: async (rid, deadline) => {
        const step = scenarios[input.scenario].steps[calls.length];
        calls.push({ rid, deadline, at: now });
        assert.ok(step !== undefined, "unexpected extra send attempt");
        now += input.scenario === "backoff cannot fit" ? 14_950 : input.elapsed;
        return respond(rid, input.message.id, step, abort);
      },
    });
  return {
    calls,
    run,
    restore: () => {
      jitter.mockRestore();
      clock.mockRestore();
    },
  };
}

async function assertSend(input: ReturnType<typeof drawSend>) {
  const { calls, run, restore } = script(input, new AbortController());
  try {
    const outcome = await run();
    checkAttempts(input, calls);
    const { tag, code } = scenarios[input.scenario];
    expect(outcome).toMatchObject({ tag, messageId: input.message.id });
    expect("code" in outcome ? outcome.code : undefined).toBe(code);
  } finally {
    restore();
  }
}

function checkAttempts(
  input: ReturnType<typeof drawSend>,
  calls: ReturnType<typeof script>["calls"],
) {
  expect(calls).toHaveLength(scenarios[input.scenario].steps.length);
  expect(new Set(calls.map(({ rid }) => rid)).size).toBe(calls.length);
  for (const [index, { rid, deadline, at }] of calls.entries()) {
    expect(at).toBe(1000 + index * input.elapsed + ([0, 100, 600][index] ?? 0));
    expect(deadline).toBe(16_000);
    expect(rid).toMatch(/^[0-9a-f]{32}$/u);
  }
}

describe("adapter send", () => {
  test(
    "send attempts have fresh ids and one deadline without erasing possible admission",
    async () =>
      reachRun(propertySettings(), scenarioNames, async (tc, hit) => {
        const input = drawSend(tc);
        await assertSend(input);
        hit(input.scenario);
      }),
    propertyTimeout(5000),
  );

  test("a manual retry refused by the gateway stays retryable until admitted", async () => {
    const fx = inboxFixture();
    const to = fx.session.handles.sender(wireDelivery(1).from, "team");
    const args = { to, kind: "update", content: "x" };
    const steps = ["cancel", "refused", "admitted"] as const;
    let attempt = 0;
    try {
      fx.register(
        ["team"],
        transport(async (frame) => {
          assert.ok(frame.op === "send");
          const step = steps[attempt++];
          assert.ok(step);
          return respond(frame.rid, frame.message.id, step, new AbortController());
        }),
      );
      const first = await fx.tool.run("peers_send", args);
      assert.ok("outcome" in first.details.value);
      const retryOf = first.details.value.id;
      const refused = await fx.tool.run("peers_send", { ...args, retryOf });
      expect(refused.details).toMatchObject({ value: { outcome: { tag: "not_admitted" } } });
      const admitted = await fx.tool.run("peers_send", { ...args, retryOf });
      expect(admitted.details).toMatchObject({ value: { outcome: { tag: "admitted" } } });
      expect(fx.session.unsure.lookup(first.details.value.messageId)).toBeUndefined();
      expect(attempt).toBe(3);
    } finally {
      fx.session.close();
    }
  });

  test("a manual retry refused before a write does not settle the original unknown send", async () => {
    const fx = inboxFixture();
    const { from } = wireDelivery(1);
    const to = fx.session.handles.sender(from, "team");
    const args = { to, kind: "update", content: "x" };
    const request = vi
      .fn<Connection["request"]>()
      .mockRejectedValue(new ConnectionFailureError("cancelled", true));
    try {
      fx.register(["team"], transport(request));
      const first = await fx.tool.run("peers_send", args);
      const [sent] = request.mock.calls;
      assert.ok(sent?.[0].op === "send");
      const retryOf = sent[0].message.id;
      expect(first.details).toMatchObject({ value: { outcome: { tag: "unknown" } } });
      fx.register(["other"], transport(request));
      await fx.tool.run("peers_send", { ...args, retryOf });
      expect(request).toHaveBeenCalledOnce();
      expect(fx.session.unsure.lookup(retryOf)?.entry.message.id).toBe(retryOf);
    } finally {
      fx.session.close();
    }
  });
});
