import process from "node:process";
import type {
  AssistantMessageEvent,
  AssistantMessageEventStream,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createAgentSdkStream } from "../bridge";
import type { BridgeEvent } from "../bridge";
import { SdkResultError } from "../sdk/errors";
import { contextFixture, drain, sonnet } from "./fixtures";

const context = contextFixture({
  systemPrompt: "Be concise.",
  messages: [{ role: "user", content: "Hello" }],
  tools: [],
});

async function piEvents(
  events: ReadonlyArray<BridgeEvent>,
  options: SimpleStreamOptions = {},
): Promise<Array<AssistantMessageEvent>> {
  async function* run(): AsyncGenerator<BridgeEvent> {
    yield* events;
  }

  return drain(createAgentSdkStream({ model: sonnet, context, options, run }));
}

async function* failingRun(): AsyncGenerator<BridgeEvent> {
  yield { type: "text_delta", text: "Partial" };
  throw new Error("adapter defect");
}

function breakTerminalPush(stream: AssistantMessageEventStream, type: "done" | "error") {
  const push = stream.push.bind(stream);

  return vi.spyOn(stream, "push").mockImplementation((event: AssistantMessageEvent) => {
    if (event.type === type) {
      throw new Error("finalization defect");
    }

    push(event);
  });
}

function terminalPushes(push: ReturnType<typeof breakTerminalPush>): number {
  return push.mock.calls.filter(([event]) => event.type === "done" || event.type === "error")
    .length;
}

function streamOf(event: BridgeEvent): AssistantMessageEventStream {
  async function* run(): AsyncGenerator<BridgeEvent> {
    yield event;
  }

  return createAgentSdkStream({ model: sonnet, context, options: {}, run });
}

function contentIndexes(events: ReadonlyArray<AssistantMessageEvent>): Array<number> {
  return events.flatMap((event) => ("contentIndex" in event ? [event.contentIndex] : []));
}

function terminalOf(events: ReadonlyArray<AssistantMessageEvent>) {
  const terminal = events.at(-1);

  if (terminal?.type === "done") {
    return { reason: terminal.reason, message: terminal.message };
  }

  if (terminal?.type === "error") {
    return { reason: terminal.reason, message: terminal.error };
  }

  throw new Error("test setup: stream did not end with a terminal event");
}

describe("provider event streaming", () => {
  test("streams thinking and text as distinct content blocks, one open at a time", async () => {
    const events = await piEvents([
      { type: "thinking_delta", text: "Let me " },
      { type: "thinking_delta", text: "think." },
      { type: "text_delta", text: "Answer." },
      { type: "thinking_delta", text: "More." },
      { type: "done", reason: "stop" },
    ]);

    expect(events.map((event) => event.type)).toStrictEqual([
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "text_start",
      "text_delta",
      "text_end",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "done",
    ]);
    expect(contentIndexes(events)).toStrictEqual([0, 0, 0, 0, 1, 1, 1, 2, 2, 2]);
    expect(events[4]).toMatchObject({ type: "thinking_end", content: "Let me think." });
    expect(terminalOf(events).message.content).toStrictEqual([
      { type: "thinking", thinking: "Let me think." },
      { type: "text", text: "Answer." },
      { type: "thinking", thinking: "More." },
    ]);
  });

  test("ends the Pi turn with every deferred tool call the model batched, after any text", async () => {
    const events = await piEvents([
      { type: "text_delta", text: "Reading both." },
      {
        type: "tool_calls",
        calls: [
          { id: "tool-1", name: "read", arguments: { path: "package.json" } },
          { id: "tool-2", name: "read", arguments: { path: "README.md" } },
        ],
      },
    ]);

    expect(events.map((event) => event.type)).toStrictEqual([
      "start",
      "text_start",
      "text_delta",
      "text_end",
      "toolcall_start",
      "toolcall_end",
      "toolcall_start",
      "toolcall_end",
      "done",
    ]);
    const { reason, message } = terminalOf(events);
    expect(reason).toBe("toolUse");
    expect(message.stopReason).toBe("toolUse");
    expect(message.content).toStrictEqual([
      { type: "text", text: "Reading both." },
      { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "package.json" } },
      { type: "toolCall", id: "tool-2", name: "read", arguments: { path: "README.md" } },
    ]);
  });
});

describe("provider failures", () => {
  test("fails when the run ends without a terminal event", async () => {
    const events = await piEvents([{ type: "text_delta", text: "Truncated" }]);

    const { reason, message } = terminalOf(events);
    expect(reason).toBe("error");
    expect(message.content).toStrictEqual([{ type: "text", text: "Truncated" }]);
    expect(message.errorMessage).toBe(
      "pi-claude bug: the turn finished without a final result. Report it with `/claude status` output.",
    );
  });
});

describe("broken stderr", () => {
  const stderr = process.stderr;
  const ttyDescriptor = Object.getOwnPropertyDescriptor(stderr, "isTTY");

  afterEach(() => {
    vi.restoreAllMocks();

    if (ttyDescriptor === undefined) {
      Reflect.deleteProperty(stderr, "isTTY");
    } else {
      Object.defineProperty(stderr, "isTTY", ttyDescriptor);
    }
  });

  async function drainWithBrokenStderr(run: () => AsyncIterable<BridgeEvent>) {
    Object.defineProperty(stderr, "isTTY", { configurable: true, value: false });
    vi.spyOn(stderr, "write").mockImplementation(() => {
      throw new Error("EPIPE");
    });
    let unhandled = 0;

    const listener = (): void => {
      unhandled++;
    };

    process.on("unhandledRejection", listener);

    try {
      const events = await drain(
        createAgentSdkStream({ model: sonnet, context, options: {}, run }),
      );

      for (let turn = 0; turn < 2; turn += 1) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }

      return { events, unhandled };
    } finally {
      process.off("unhandledRejection", listener);
    }
  }

  test("a rejecting run still ends the stream with an error", async () => {
    const { events, unhandled } = await drainWithBrokenStderr(failingRun);
    expect(terminalOf(events).reason).toBe("error");
    expect(unhandled).toBe(0);
  });

  test("a throw while pushing the error event still ends the stream and settles its result", async () => {
    const stream = streamOf({
      type: "failed",
      error: new SdkResultError({ terminalReason: undefined, category: "usage-limit" }),
    });

    const push = breakTerminalPush(stream, "error");
    const events = await drain(stream);
    expect(events.map((item) => item.type)).toStrictEqual(["start"]);
    expect(terminalPushes(push)).toBe(1);
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "error" });
  });

  test("a throw while pushing the done event still ends the stream and settles its result", async () => {
    const stream = streamOf({ type: "done", reason: "stop" });
    const push = breakTerminalPush(stream, "done");
    const events = await drain(stream);
    expect(events.map((item) => item.type)).toStrictEqual(["start"]);
    expect(terminalPushes(push)).toBe(1);
    await expect(stream.result()).resolves.toMatchObject({ stopReason: "stop" });
  });
});

async function printedCallReply(text: string) {
  const stream = createAgentSdkStream({
    model: sonnet,
    context: contextFixture({
      systemPrompt: "s",
      messages: [{ role: "user", content: "go" }],
      tools: [],
    }),
    options: undefined,
    async *run() {
      yield { type: "text_delta", text } satisfies BridgeEvent;
      yield { type: "done", reason: "stop" } satisfies BridgeEvent;
    },
  });

  return stream.result();
}

describe("printed tool call recovery", () => {
  test("a reply ending in a printed call becomes a reserved validation call", async () => {
    const message = await printedCallReply('ok\n<call id="x" tool="mcp__pi__read">{}</call>');
    expect(message.stopReason).toBe("toolUse");
    expect(message.content.at(-1)).toMatchObject({
      type: "toolCall",
      name: "pi_claude_sdk_validation_error",
      arguments: { error: "printed_tool_call" },
    });
  });
});
