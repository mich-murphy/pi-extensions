import { readFileSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { showHandledInput } from "./handled-input.ts";

const directory = process.env.BOMBADIL_INBOX ?? "";
const admissionFile = join(directory, "admitted");
const TOKEN = /peer-msg-\d+/gu;
let calls = 0;

function reply(model: Model<Api>, stopReason: "toolUse" | "stop" | "aborted"): AssistantMessage {
  calls += 1;

  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    content:
      stopReason === "toolUse"
        ? [{ type: "toolCall", id: `take-${calls}`, name: "peers_take", arguments: { limit: 8 } }]
        : [{ type: "text", text: "taken" }],
    stopReason,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const decodeTaken = Schema.decodeUnknownOption(
  Schema.Struct({
    value: Schema.Struct({
      messages: Schema.Array(Schema.Struct({ content: Schema.String })),
    }),
  }),
);

function requestMessages(count: number): void {
  writeFileSync(join(directory, "send"), String(count));
}

function registerProbe(pi: ExtensionAPI) {
  const seen = new Set<string>();
  let duplicate: string | undefined;
  let final = false;
  let takenOrder = "";
  let phase = "start";
  let drainReturned = false;

  const show = (ctx: ExtensionContext): void => {
    ctx.ui.setStatus(
      "peers-probe",
      `peers-probe taken=${seen.size} dup=${duplicate ?? "none"} final=${final ? "yes" : "no"}`,
    );
    const admitted = readFileSync(admissionFile, "utf8");
    ctx.ui.setStatus("inbox", `inbox admitted=${admitted} taken=${takenOrder} phase=${phase}`);
  };

  pi.on("session_start", (_event, ctx) => {
    show(ctx);
    showHandledInput(ctx);
    watchFile(admissionFile, { interval: 50, persistent: false }, () => {
      show(ctx);
    });
    requestMessages(1);
  });
  pi.on("session_shutdown", () => {
    unwatchFile(admissionFile);
  });
  const advance = (): void => {
    if (phase === "start" && seen.size === 1) {
      phase = "second";
      requestMessages(2);
    } else if (phase === "second" && seen.size === 2) {
      phase = "ready";
    } else if (phase === "drain" && drainReturned) {
      phase = "drained";
    }
  };

  pi.on("agent_settled", ({ aborted }, ctx) => {
    if (!aborted) {
      advance();
    } else if (phase === "hold") {
      phase = "aborted";
      writeFileSync(join(directory, "reconnect"), "");
    }

    show(ctx);
  });

  const recordMessage = (content: string): void => {
    for (const token of content.match(TOKEN) ?? []) {
      duplicate ??= seen.has(token) ? token : undefined;
      seen.add(token);
      takenOrder += token.slice("peer-msg-".length);
    }

    final ||= content.includes(" final ");
  };

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "peers_take" || event.isError) {
      return;
    }

    const taken = decodeTaken(event.details);

    if (Option.isNone(taken)) {
      return;
    }

    for (const { content } of taken.value.value.messages) {
      recordMessage(content);
    }

    drainReturned ||= phase === "drain";
    show(ctx);
  });

  return {
    hold: () => {
      phase = "hold";
      requestMessages(8);
    },
    drain: () => {
      phase = "drain";
    },
  };
}

function prompt(transcript: TranscriptContext): string | undefined {
  const last = transcript.messages.at(-1);

  if (last?.role !== "user") {
    return undefined;
  }

  return typeof last.content === "string"
    ? last.content
    : last.content.find((part) => part.type === "text")?.text;
}

function streamUntilEscape(model: Model<Api>, signal: AbortSignal | undefined) {
  const stream = createAssistantMessageEventStream();
  const abort = (): void => {
    const message = reply(model, "aborted");
    stream.push({ type: "error", reason: "aborted", error: message });
    stream.end(message);
  };

  if (signal?.aborted === true) {
    abort();
  } else {
    signal?.addEventListener("abort", abort, { once: true });
  }

  return stream;
}

export default function bombadilPeersHarness(pi: ExtensionAPI): void {
  const inbox = registerProbe(pi);
  pi.registerProvider("scripted", {
    baseUrl: "offline://scripted",
    apiKey: "offline-not-a-credential",
    api: "offline-scripted",
    models: [
      {
        id: "peers",
        name: "Scripted peers_take caller",
        reasoning: false,
        input: ["text"],
        contextWindow: 200_000,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
    streamSimple: (model, transcript, options) => {
      const messageText = prompt(transcript);

      if (messageText === "hold inbox") {
        inbox.hold();

        return streamUntilEscape(model, options?.signal);
      }

      if (messageText === "take inbox") {
        inbox.drain();
      }

      const stream = createAssistantMessageEventStream();
      const message = reply(
        model,
        transcript.messages.at(-1)?.role === "toolResult" ? "stop" : "toolUse",
      );
      queueMicrotask(() => {
        stream.push({ type: "start", partial: { ...message, content: [], stopReason: "stop" } });
        stream.push({
          type: "done",
          reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
          message,
        });
        stream.end(message);
      });

      return stream;
    },
  });
}
