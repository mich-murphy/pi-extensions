import { getEventListeners } from "node:events";
import { assert, describe, expect, test, vi } from "vitest";
import type { BridgeEvent } from "../bridge";
import type { RunSdkQuery } from "../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet, textDelta } from "./fixtures";
import { failureOf } from "./runner-fixture";
import { withStderr } from "./support/diagnostics";
import { scriptedQuery } from "./support/sdk";
import type { SdkFrame } from "./support/sdk";
import {
  cancelledText,
  captureRead,
  expectPiEvents,
  nextEventLoopTurn,
  piTurn,
  sdkRunner,
} from "./turn-fixture";

const watchError = "An extension that watches requests to Claude failed, so the turn stopped.";
const privateFailure = new Error("private callback error");
const privateAbort = new Error("private observer cancellation");
const done = resultMessage();
const deferred = resultMessage({ terminal_reason: "tool_deferred", stop_reason: "tool_use" });
const init = {
  type: "system",
  subtype: "init",
  claude_code_version: "2.1.317",
  private: "raw init",
};
const malformed = resultMessage({ is_error: "private malformed flag" });
const delta = textDelta("raw delta");
const suffix = textDelta("suffix not observed");
const closed = [{ query: 0, aborted: true }];
const stopped = { type: "done", reason: "stop" };
const toolCalls = {
  type: "tool_calls",
  calls: [{ id: "tool-999", name: "read", arguments: { path: "fixture" } }],
};

const failure = (tag: string, details: object) => {
  const error: unknown = expect.objectContaining({ _tag: tag, ...details });
  return { type: "failed", error };
};
const observerFailure = (operation: "payload" | "event") =>
  failure("SdkInstrumentationError", { operation, message: watchError });
const cancelled = (operation: "start" | "iterate") =>
  failure("SdkQueryError", { operation, reason: { _tag: "Cancelled" }, message: cancelledText });
const malformedFailure = failure("SdkProtocolError", {
  messageType: "result",
  detail: "is_error: Expected boolean",
});
const visible = (text: string): BridgeEvent => ({ type: "text_delta", text });
const outputBefore = [
  visible("before"),
  visible("still before"),
  visible("three"),
  visible("four"),
];
const prefixFrames = [
  textDelta("before"),
  textDelta("still before"),
  textDelta("three"),
  textDelta("four"),
];

const actions = {
  release: (gate: PromiseWithResolvers<undefined>) => {
    gate.resolve(undefined);
  },
  reject: (gate: PromiseWithResolvers<undefined>) => {
    gate.reject(privateFailure);
  },
  abort: (_gate: PromiseWithResolvers<undefined>, parent: AbortController) => {
    parent.abort(privateAbort);
  },
};
const payloadCases = [
  ["release", [stopped], [done], [{ query: 0, step: 0 }], closed],
  ["reject", [observerFailure("payload")], [], [], []],
  ["abort", [cancelled("start")], [], [], []],
] as const;

const eventTargets = [
  {
    label: "an ignored init",
    frame: init,
    prefixLength: 0,
    rest: [done],
    output: [stopped],
    capture: false,
  },
  {
    label: "a text delta",
    frame: delta,
    prefixLength: 1,
    rest: [done],
    output: [visible("raw delta"), stopped],
    capture: false,
  },
  {
    label: "a malformed result",
    frame: malformed,
    prefixLength: 2,
    rest: [],
    output: [malformedFailure],
    capture: false,
  },
  {
    label: "a clean deferral",
    frame: deferred,
    prefixLength: 4,
    rest: [],
    output: [toolCalls],
    capture: true,
  },
];
const eventCases = eventTargets.flatMap((target) => [
  { ...target, action: "release" as const, extraSeen: target.rest, extraOutput: target.output },
  { ...target, action: "reject" as const, extraSeen: [], extraOutput: [observerFailure("event")] },
  { ...target, action: "abort" as const, extraSeen: [], extraOutput: [cancelled("iterate")] },
]);

async function captureIfRequired(
  params: Parameters<typeof captureRead>[0],
  shouldCapture: boolean,
) {
  if (shouldCapture) {
    await captureRead(params, "tool-999");
  }
}

function gateCallback<T>(
  target: T,
  entered: PromiseWithResolvers<undefined>,
  gate: PromiseWithResolvers<undefined>,
) {
  return (observed: T): Promise<undefined> | undefined => {
    if (Object.is(observed, target)) {
      entered.resolve(undefined);
      return gate.promise;
    }
    return undefined;
  };
}

function stalled(entered: PromiseWithResolvers<undefined>, gate: PromiseWithResolvers<undefined>) {
  return async () => {
    entered.resolve(undefined);
    return gate.promise;
  };
}

describe("Claude request and stream observers", () => {
  test.each(payloadCases)(
    "waits for payload admission before opening the query: %s",
    async (action, expectedOutput, expectedSeen, pulls, returns) => {
      const gate = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const parent = new AbortController();
      const seen: Array<unknown> = [];
      const onResponse = vi.fn<() => void>();
      const sdk = scriptedQuery({ steps: [() => done, () => suffix] });
      const turn = drain(
        sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, {
          signal: parent.signal,
          onResponse,
          onPayload: stalled(entered, gate),
          onProviderStreamEvent(frame) {
            seen.push(frame);
          },
        }),
      );
      try {
        await entered.promise;
        await nextEventLoopTurn();
        expect(sdk.calls).toStrictEqual([]);
        expect(sdk.pulls).toStrictEqual([]);
        expect(seen).toStrictEqual([]);
        actions[action](gate, parent);
        await expect(turn).resolves.toStrictEqual(expectedOutput);
      } finally {
        gate.resolve(undefined);
        await turn;
      }
      expect(seen).toStrictEqual(expectedSeen);
      expect(sdk.calls).toHaveLength(returns.length);
      expect(sdk.pulls).toStrictEqual(pulls);
      expect(sdk.returns).toStrictEqual(returns);
      expect(onResponse).not.toHaveBeenCalled();
    },
  );

  test.each(eventCases)(
    "does not read ahead or normalize $label before the observer can $action",
    async ({ frame, prefixLength, rest, capture, action, extraSeen, extraOutput }) => {
      const gate = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const parent = new AbortController();
      const prefix = prefixFrames.slice(0, prefixLength);
      const observed: Array<unknown> = [];
      const emitted: Array<BridgeEvent> = [];
      const onResponse = vi.fn<() => void>();
      const pause = gateCallback<unknown>(frame, entered, gate);
      const sdk = scriptedQuery({
        steps: [
          ...prefix.map((prior) => () => prior),
          async (params) => {
            await captureIfRequired(params, capture);
            return frame;
          },
          ...rest.map((after) => () => after),
          () => suffix,
        ],
      });
      const run = sdkRunner(sdk.runSdkQuery);
      const consume = async () => {
        for await (const event of run(requestFixture(), sonnet, {
          signal: parent.signal,
          onResponse,
          async onProviderStreamEvent(seen) {
            observed.push(seen);
            return pause(seen);
          },
        })) {
          emitted.push(event);
        }
      };
      const finished = consume();
      try {
        await entered.promise;
        await nextEventLoopTurn();
        expect(sdk.calls).toHaveLength(1);
        expect(observed).toStrictEqual([...prefix, frame]);
        expect(observed.at(-1)).toBe(frame);
        expect(sdk.pulls).toStrictEqual(
          Array.from({ length: prefixLength + 1 }, (_, step) => ({ query: 0, step })),
        );
        expect(emitted).toStrictEqual(outputBefore.slice(0, prefixLength));
        expect(sdk.returns).toStrictEqual([]);
        actions[action](gate, parent);
        await finished;
      } finally {
        gate.resolve(undefined);
        await finished;
      }
      expect(emitted).toStrictEqual([...outputBefore.slice(0, prefixLength), ...extraOutput]);
      expect(observed).toStrictEqual([...prefix, frame, ...extraSeen]);
      expect(sdk.pulls).toStrictEqual(
        Array.from({ length: prefixLength + 1 + extraSeen.length }, (_, step) => ({
          query: 0,
          step,
        })),
      );
      expect(sdk.returns).toStrictEqual(closed);
      expect(onResponse).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["payload", "onPayload", [], [], "start"],
    ["event", "onProviderStreamEvent", [{ query: 0, step: 0 }], closed, "iterate"],
  ] as const)(
    "cancels Pi while the %s observer is pending and handles its later rejection",
    async (_label, callback, pulls, returns, operation) => {
      await withStderr(async (writes) => {
        const gate = Promise.withResolvers<undefined>();
        const entered = Promise.withResolvers<undefined>();
        const parent = new AbortController();
        const sdk = scriptedQuery({ steps: [() => textDelta("unadmitted contents"), () => done] });
        const turn = expectPiEvents(
          piTurn(sdkRunner(sdk.runSdkQuery), {
            signal: parent.signal,
            [callback]: stalled(entered, gate),
          }),
          [["start"], ["error", "aborted"]],
        );
        try {
          await entered.promise;
          expect(sdk.pulls).toStrictEqual(pulls);
          expect(sdk.returns).toStrictEqual([]);
          parent.abort(privateAbort);
          const message = await turn;
          expect(message.content).toStrictEqual([]);
          expect(message.errorMessage).toBe("The request was cancelled.");
          expect(sdk.calls).toHaveLength(returns.length);
          expect(sdk.pulls).toStrictEqual(pulls);
          expect(sdk.returns).toStrictEqual(returns);
          expect(writes).toStrictEqual([
            `[claude-error] {"schemaVersion":1,"kind":"cancelled","errorTag":"SdkQueryError","operation":"${operation}"}\n`,
          ]);
        } finally {
          gate.reject(privateFailure);
          await nextEventLoopTurn();
        }
      });
    },
  );

  test("direct consumer return interrupts the pending event observer even if SDK cleanup rejects", async () => {
    const gate = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    const sdk = scriptedQuery({
      steps: [() => textDelta("unadmitted contents"), () => done],
      close() {
        throw privateFailure;
      },
    });
    const iterator = sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, {
      onProviderStreamEvent: stalled(entered, gate),
    })[Symbol.asyncIterator]();
    const pending = iterator.next();
    try {
      await entered.promise;
      expect(sdk.returns).toStrictEqual([]);
      const returned = iterator.return?.();
      assert(returned);
      await expect(returned).resolves.toStrictEqual({ done: true, value: undefined });
      await expect(pending).resolves.toStrictEqual({ done: true, value: undefined });
      expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
      expect(sdk.returns).toStrictEqual(closed);
    } finally {
      gate.reject(privateFailure);
      await nextEventLoopTurn();
    }
  });

  test("a failed observer after capture gives Pi a safe error, not a tool call", async () => {
    await withStderr(async (writes) => {
      const sdk = scriptedQuery({
        steps: [
          async (params) => {
            await captureRead(params);
            return deferred;
          },
          () => done,
        ],
      });
      const run = sdkRunner(sdk.runSdkQuery);
      const stream = piTurn((_request, model, options) => run(requestFixture(), model, options), {
        onProviderStreamEvent() {
          throw privateFailure;
        },
      });
      const message = await expectPiEvents(stream, [["start"], ["error", "error"]]);
      expect(message.errorMessage).toBe(
        "An extension that watches requests to Claude failed, so the turn stopped.",
      );
      expect(message.content).toStrictEqual([]);
      expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
      expect(sdk.returns).toStrictEqual(closed);
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"provider","errorTag":"SdkInstrumentationError"}\n',
      ]);
    });
  });
});

const abortReason = new Error("private abort detail");
const completed = resultMessage();
const usageLimit = resultMessage({ is_error: true, terminal_reason: "blocking_limit" });
const cancelledQuery = (operation: "start" | "iterate") => ({
  _tag: "SdkQueryError",
  operation,
  reason: { _tag: "Cancelled" },
  message: cancelledText,
});
const unrelated = () => undefined;

describe("Claude SDK cancellation", () => {
  test("rejects an already cancelled turn before opening the SDK", async () => {
    const sdk = scriptedQuery({ steps: [() => completed] });
    const events = await drain(
      sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, {
        signal: AbortSignal.abort(abortReason),
      }),
    );
    expect(failureOf(events)).toMatchObject(cancelledQuery("start"));
    expect(sdk.calls).toStrictEqual([]);
    expect(sdk.pulls).toStrictEqual([]);
    expect(sdk.returns).toStrictEqual([]);
  });

  test("keeps the admitted partial reply and classifies cancellation at SDK EOF", async () => {
    await withStderr(async (writes) => {
      const parent = new AbortController();
      const seenSignals: Array<AbortSignal> = [];
      const observed: Array<BridgeEvent> = [];
      const run = sdkRunner(async function* (params) {
        const signal = params.options?.abortController?.signal;
        assert(signal);
        seenSignals.push(signal);
        yield textDelta("Partial");
        parent.abort(abortReason);
      });
      const stream = piTurn(
        async function* (...args) {
          for await (const event of run(...args)) {
            observed.push(event);
            yield event;
          }
        },
        { signal: parent.signal },
      );
      const message = await expectPiEvents(stream, [
        ["start"],
        ["text_start", 0],
        ["text_delta", 0, "Partial"],
        ["text_end", 0, "Partial"],
        ["error", "aborted"],
      ]);
      expect(failureOf(observed.slice(1))).toMatchObject(cancelledQuery("iterate"));
      expect(message.content).toStrictEqual([{ type: "text", text: "Partial" }]);
      expect(message.errorMessage).toBe("The request was cancelled.");
      expect(seenSignals).toHaveLength(1);
      expect(seenSignals[0]?.reason).toBe(abortReason);
      expect(writes).toStrictEqual([
        '[claude-error] {"schemaVersion":1,"kind":"cancelled","errorTag":"SdkQueryError","operation":"iterate"}\n',
      ]);
    });
  });

  test("discards a settled cancelled read and waits for SDK cleanup before ending the turn", async () => {
    const enteredClose = Promise.withResolvers<undefined>();
    const releaseClose = Promise.withResolvers<undefined>();
    const lifecycle: Array<string> = [];
    const parent = new AbortController();
    const sdk = scriptedQuery({
      steps: [
        () => {
          parent.abort(abortReason);
          return textDelta("late");
        },
        () => completed,
      ],
      async close() {
        lifecycle.push("close entered");
        enteredClose.resolve(undefined);
        await releaseClose.promise;
        lifecycle.push("close finished");
      },
    });
    const turn = drain(
      sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, { signal: parent.signal }),
    ).then((events) => {
      lifecycle.push("turn finished");
      return events;
    });
    try {
      await enteredClose.promise;
      await nextEventLoopTurn();
      expect(lifecycle).toStrictEqual(["close entered"]);
    } finally {
      releaseClose.resolve(undefined);
      await turn;
    }
    expect(lifecycle).toStrictEqual(["close entered", "close finished", "turn finished"]);
    expect(failureOf(await turn)).toMatchObject(cancelledQuery("iterate"));
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.calls[0]?.options?.abortController?.signal.reason).toBe(abortReason);
    expect(sdk.returns).toStrictEqual(closed);
  });

  test("cancels an actually pending SDK read without waiting for it and handles a later rejection", async () => {
    const parent = new AbortController();
    const reading = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<SdkFrame>();
    const releaseClose = Promise.withResolvers<undefined>();
    const lifecycle: Array<string> = [];
    const sdk = scriptedQuery({
      steps: [
        async () => {
          reading.resolve(undefined);
          return pending.promise;
        },
        () => completed,
      ],
      async close() {
        lifecycle.push("close requested");
        await releaseClose.promise;
        lifecycle.push("close finished");
      },
    });
    const turn = drain(
      sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, { signal: parent.signal }),
    ).then((events) => {
      lifecycle.push("turn finished");
      return events;
    });
    try {
      await reading.promise;
      expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
      expect(sdk.returns).toStrictEqual([]);
      expect(sdk.calls[0]?.options?.abortController?.signal.aborted).toBe(false);
      parent.abort(abortReason);
      await nextEventLoopTurn();
      expect(lifecycle).toStrictEqual(["close requested", "turn finished"]);
      expect(failureOf(await turn)).toMatchObject(cancelledQuery("iterate"));
      expect(sdk.calls[0]?.options?.abortController?.signal.reason).toBe(abortReason);
      expect(sdk.returns).toStrictEqual(closed);
    } finally {
      pending.reject(new Error("private late SDK read failure"));
      releaseClose.resolve(undefined);
      await turn;
      await nextEventLoopTurn();
    }
    expect(lifecycle).toStrictEqual(["close requested", "turn finished", "close finished"]);
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.returns).toStrictEqual(closed);
  });

  test("direct return joins SDK cleanup after the read settles", async () => {
    const reading = Promise.withResolvers<undefined>();
    const pending = Promise.withResolvers<SdkFrame>();
    const closing = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const ledger: Array<string> = [];
    const closeSignals: Array<boolean | undefined> = [];
    const query = vi.fn<RunSdkQuery>(async function* (params) {
      try {
        reading.resolve(undefined);
        yield await pending.promise;
      } finally {
        closeSignals.push(params.options?.abortController?.signal.aborted);
        ledger.push("close entered");
        closing.resolve(undefined);
        await release.promise;
        ledger.push("close finished");
      }
    });
    const iterator = sdkRunner(query)(requestFixture(), sonnet)[Symbol.asyncIterator]();
    const first = iterator.next();
    await reading.promise;
    expect(ledger).toStrictEqual([]);
    pending.resolve(textDelta("Admitted."));
    await expect(first).resolves.toStrictEqual({
      done: false,
      value: { type: "text_delta", text: "Admitted." },
    });
    const returned = iterator.return?.().then((ack) => {
      ledger.push("return acknowledged");
      return ack;
    });
    try {
      await closing.promise;
      await nextEventLoopTurn();
      expect(ledger).toStrictEqual(["close entered"]);
      expect(closeSignals).toStrictEqual([true]);
    } finally {
      release.resolve(undefined);
      await returned;
    }
    await expect(returned).resolves.toStrictEqual({ done: true, value: undefined });
    expect(ledger).toStrictEqual(["close entered", "close finished", "return acknowledged"]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(closeSignals).toStrictEqual([true]);
  });

  test("detaches query abort listeners after a completed and a failed turn without aborting the caller", async () => {
    const { signal } = new AbortController();
    signal.addEventListener("abort", unrelated);
    const counts: Array<number> = [];
    const pulling = (frame: SdkFrame) => () => {
      counts.push(getEventListeners(signal, "abort").length);
      return frame;
    };
    const sdk = scriptedQuery({ steps: [pulling(completed)] }, { steps: [pulling(usageLimit)] });
    const run = sdkRunner(sdk.runSdkQuery);
    try {
      await expect(drain(run(requestFixture(), sonnet, { signal }))).resolves.toStrictEqual([
        { type: "done", reason: "stop" },
      ]);
      expect(getEventListeners(signal, "abort")).toStrictEqual([unrelated]);
      expect(failureOf(await drain(run(requestFixture(), sonnet, { signal })))).toMatchObject({
        _tag: "SdkResultError",
        terminalReason: "blocking_limit",
      });
      expect(getEventListeners(signal, "abort")).toStrictEqual([unrelated]);
      expect(signal.aborted).toBe(false);
      expect(counts).toStrictEqual([2, 2]);
      expect(sdk.returns).toStrictEqual([
        { query: 0, aborted: true },
        { query: 1, aborted: true },
      ]);
    } finally {
      signal.removeEventListener("abort", unrelated);
    }
  });

  test("keeps the explicit usage-limit failure when the same SDK pull cancels", async () => {
    const parent = new AbortController();
    const sdk = scriptedQuery({
      steps: [
        () => {
          parent.abort(abortReason);
          return usageLimit;
        },
        () => completed,
      ],
    });
    const events = await drain(
      sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, { signal: parent.signal }),
    );
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkResultError",
      category: "usage-limit",
      terminalReason: "blocking_limit",
      message: "Claude usage or billing limit reached; `/claude usage` shows your limits.",
    });
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.returns).toStrictEqual(closed);
  });

  test("keeps the explicit usage-limit failure when its event observer cancels", async () => {
    const parent = new AbortController();
    const seen: Array<unknown> = [];
    const sdk = scriptedQuery({ steps: [() => usageLimit, () => completed] });
    const events = await drain(
      sdkRunner(sdk.runSdkQuery)(requestFixture(), sonnet, {
        signal: parent.signal,
        onProviderStreamEvent(frame) {
          seen.push(frame);
          parent.abort(abortReason);
        },
      }),
    );
    expect(failureOf(events)).toMatchObject({
      _tag: "SdkResultError",
      category: "usage-limit",
      terminalReason: "blocking_limit",
      message: "Claude usage or billing limit reached; `/claude usage` shows your limits.",
    });
    expect(seen).toStrictEqual([usageLimit]);
    expect(sdk.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(sdk.returns).toStrictEqual(closed);
  });
});
