import { spawn } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Context,
  Model,
  SimpleStreamOptions,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { RETRY_WAIT_CHANNEL } from "../../../shared/retry-wait.ts";
import { TOOL_NAMES } from "../../contract.ts";
import { waitForGate } from "./real-gates.ts";

const root = process.cwd();
const child = process.env.PI_SUBAGENTS_BOOTSTRAP !== undefined;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const call = (name: string, args: ToolCall["arguments"]): ToolCall => ({
  type: "toolCall",
  name,
  arguments: args,
  id: `${name}-${Date.now()}`,
});
const contentText = (content: Context["messages"][number]["content"] | undefined) =>
  typeof content === "string"
    ? content
    : (content?.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? "");
const mark = (name: string) => {
  writeFileSync(join(root, name), "");
};
const answer = (text: string): AssistantMessage["content"] => [{ type: "text", text }];

function response(input: string, role?: string): AssistantMessage["content"] {
  if (role !== "user") {
    if (child && input.includes("Script timed out")) {
      return [call("gate", { name: "after-timeout" })];
    }
    return answer(`finished step: ${input}`);
  }
  if (input.startsWith("SCRIPT ")) {
    return [call("codemode", { code: input.slice(7) })];
  }
  const body = input.slice(input.indexOf("\n") + 1);
  if (!child || input.includes('outcome="')) {
    return answer("received");
  }
  if (body.startsWith("ASK ")) {
    const to = body.slice(4, 5);
    const message = body.slice(6);
    return [
      call("codemode", {
        code: `return await tools.${TOOL_NAMES.send}(${JSON.stringify({ to, message })});`,
      }),
    ];
  }
  if (body.startsWith("RUN ")) {
    return [call("codemode", { code: body.slice(4) })];
  }
  if (body.startsWith("GATE ")) {
    return [call("gate", { name: body.slice(5) })];
  }
  if (body === "REPLY GATE") {
    return [call("reply", { value: 7 }), call("gate", { name: "reply" })];
  }
  if (body === "STUBBORN") {
    return [call("stubborn", {})];
  }
  return answer(`answered: ${body}`);
}

function scripted(model: Model<string>, context: Context, options?: SimpleStreamOptions) {
  const message = context.messages.at(-1);
  const input = contentText(message?.content);
  const stream = createAssistantMessageEventStream();
  const batch = context.messages
    .slice(context.messages.findLastIndex(({ role }) => role === "assistant") + 1)
    .filter(({ role }) => role === "user")
    .map(({ content }) => contentText(content));
  const content =
    child && batch.some((text) => text.endsWith("\nREPLY BATCH transformed"))
      ? [call("reply", { value: 73 })]
      : response(input, message?.role);
  const assistant: AssistantMessage = {
    role: "assistant",
    model: model.id,
    provider: model.provider,
    api: model.api,
    content,
    stopReason: content.some(({ type }) => type === "toolCall") ? "toolUse" : "stop",
    timestamp: Date.now(),
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
  };
  const log = join(root, "activity");
  appendFileSync(
    log,
    `${JSON.stringify({ pid: process.pid, child, input, batch, role: message?.role })}\n`,
  );
  void (async () => {
    try {
      if (input.includes("HOLD SUMMARY")) {
        mark("compaction-started");
        await waitForGate(root, "compaction-release", options?.signal);
      }
      if (input === "MAIN BUSY") {
        mark("main-busy");
        await waitForGate(root, "main-release", options?.signal);
      }
      if (child && input.endsWith("\nPROVIDER ERROR")) {
        const failed = {
          ...assistant,
          content: [],
          stopReason: "error",
          errorMessage: "synthetic provider diagnostic",
        } as const;
        stream.push({ type: "error", reason: "error", error: { ...failed, content: [] } });
        stream.end({ ...failed, content: [] });
      } else {
        const reason = assistant.stopReason === "toolUse" ? "toolUse" : "stop";
        stream.push({ type: "done", reason, message: assistant });
        stream.end(assistant);
      }
    } catch {
      const error = { ...assistant, content: [], stopReason: "aborted" } as const;
      stream.push({ type: "error", reason: "aborted", error: { ...error, content: [] } });
      stream.end({ ...error, content: [] });
    }
  })();
  return stream;
}

export default function synthetic(pi: ExtensionAPI) {
  pi.registerProvider("fixture", {
    api: "subagents-real-test",
    apiKey: "test",
    baseUrl: "offline://fixture",
    models: [
      {
        id: "one",
        name: "Fixture",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 40_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: scripted,
  });
  pi.registerTool({
    name: "gate",
    label: "gate",
    description: "Block until the test opens a gate.",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id, { name }, signal) {
      mark(`${name}-started`);
      await waitForGate(root, `${name}-release`, signal);
      return { content: [{ type: "text", text: `released ${name}` }], details: {} };
    },
  });
  pi.registerTool({
    name: "stubborn",
    label: "stubborn",
    description: "Run two commands and ignore shutdown.",
    parameters: Type.Object({}),
    async execute() {
      process.on("SIGTERM", () => undefined);
      const children = [true, false].map(
        (detached) => spawn("/bin/sleep", ["25"], { detached, stdio: "ignore" }).pid,
      );
      writeFileSync(join(root, "stubborn-pids"), JSON.stringify([process.pid, ...children]));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
      return { content: [], details: {} };
    },
  });
  if (!child) {
    pi.registerCommand("arm-reload", {
      async handler(_args, ctx) {
        void (async () => {
          await waitForGate(root, "reload-now");
          await ctx.reload();
          mark("reloaded");
        })();
      },
    });
    pi.on("agent_settled", async () => {
      if (existsSync(join(root, "hold-settled"))) {
        mark("settled-started");
        await waitForGate(root, "settled-release");
      }
    });
  }
  if (child) {
    pi.registerCommand("cancel-fixture-retry", {
      async handler() {
        pi.events.emit(RETRY_WAIT_CHANNEL, { waiting: false });
      },
    });
    pi.on("turn_end", (event) => {
      if (
        event.message.role === "assistant" &&
        contentText(event.message.content).includes("COMPACTION SEED")
      ) {
        pi.events.emit(RETRY_WAIT_CHANNEL, { waiting: true });
      }
    });
    pi.on("input", async ({ text }) => {
      if (text.endsWith("\nREPLY BATCH")) {
        if (existsSync(join(root, "batch-held"))) {
          return { action: "transform", text: `${text} transformed` };
        }
        mark("batch-held");
        process.stdin.once("end", () => {
          mark("batch-eof");
        });
        await waitForGate(root, "batch-release", AbortSignal.timeout(12_000));
        return { action: "handled" };
      }
      if (
        text.includes("crash-answer") &&
        text.includes('outcome="answered"') &&
        !existsSync(join(root, "crash-release"))
      ) {
        appendFileSync(
          join(root, "activity"),
          `${JSON.stringify({ pid: process.pid, child, input: "crash-input" })}\n`,
        );
        mark("crash-input");
        await waitForGate(root, "crash-release", AbortSignal.timeout(12_000));
        return { action: "handled" };
      }
      return { action: "continue" };
    });
    pi.on("turn_end", async (event) => {
      if (
        event.toolResults.some(({ content }) => contentText(content).includes("released admission"))
      ) {
        mark("delayed-started");
        process.stdin.once("end", () => {
          mark("child-eof");
        });
        await waitForGate(root, "delayed-release", AbortSignal.timeout(10_000));
      }
    });
  }
}
