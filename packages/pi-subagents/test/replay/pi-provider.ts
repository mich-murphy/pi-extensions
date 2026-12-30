import { readFileSync } from "node:fs";
import { env } from "node:process";
import { setTimeout } from "node:timers/promises";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { replayModel } from "./convert.ts";
import { replayId, resultOf, scriptsKey, stopMarker } from "./script.ts";

const toolName = "read";
const self = import.meta.filename;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const scriptSchema = Schema.Struct({
  id: Schema.Int,
  ms: Schema.Finite,
  toolUses: Schema.Int,
  resultChars: Schema.Int,
  status: Schema.Literals(["completed", "error", "aborted", "stopped"]),
});
const readScripts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(scriptSchema)));

type Script = typeof scriptSchema.Type;

function latestId(context: Context) {
  const input = context.messages.findLast(({ role }) => role === "user");
  if (input?.role !== "user") {
    return Number.NaN;
  }
  const text =
    typeof input.content === "string"
      ? input.content
      : input.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return replayId(text);
}

function message(
  model: Model<string>,
  stopReason: AssistantMessage["stopReason"],
  content: AssistantMessage["content"],
): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
    timestamp: Date.now(),
    stopReason,
    content,
  };
}

function closeStream(
  stream: ReturnType<typeof createAssistantMessageEventStream>,
  result: AssistantMessage,
) {
  stream.push({ type: "start", partial: { ...result, content: [] } });
  switch (result.stopReason) {
    case "stop":
    case "toolUse":
    case "length": {
      stream.push({ type: "done", reason: result.stopReason, message: result });
      break;
    }
    case "error":
    case "aborted": {
      stream.push({ type: "error", reason: result.stopReason, error: result });
      break;
    }
    case "pending":
    case "deferred": {
      throw new Error("Script returned a nonterminal result");
    }
  }
  stream.end(result);
}

function nextMessage(model: Model<string>, script: Script, step: number, cancelled: boolean) {
  if (cancelled) {
    return { ...message(model, "aborted", []), errorMessage: "Script cancelled" };
  }
  if (step < script.toolUses) {
    return message(model, "toolUse", [
      {
        type: "toolCall",
        name: toolName,
        id: `replay-${script.id}-${step}`,
        arguments: { path: self, limit: 1 },
      },
    ]);
  }
  const text = resultOf(script.id, script.resultChars);
  if (script.status === "stopped") {
    return { ...message(model, "aborted", []), errorMessage: stopMarker };
  }
  if (script.status !== "completed") {
    return { ...message(model, "error", []), errorMessage: text };
  }
  return message(model, "stop", [{ type: "text", text }]);
}

function streamScripts(scripts: ReadonlyMap<number, Script>, promptId: () => number | undefined) {
  let active: Script | undefined;
  let index = 0;
  let start = 0;
  return (model: Model<string>, context: Context, options?: { signal?: AbortSignal }) => {
    if (active === undefined) {
      const id = promptId() ?? latestId(context);
      active = scripts.get(id) ?? { id, ms: 0, toolUses: 0, resultChars: 0, status: "completed" };
      start = performance.now();
    }
    const stream = createAssistantMessageEventStream();
    const script = active;
    const step = index++;
    const at = start + (script.ms * (step + 1)) / (script.toolUses + 1);
    const finish = (cancelled: boolean) => {
      closeStream(stream, nextMessage(model, script, step, cancelled));
    };
    void setTimeout(Math.max(0, at - performance.now()), undefined, {
      signal: options?.signal,
    }).then(
      () => {
        finish(false);
        return undefined;
      },
      () => {
        finish(true);
        return undefined;
      },
    );
    return stream;
  };
}

export function replayProvider(pi: ExtensionAPI) {
  let prompted: number | undefined;
  pi.on("before_agent_start", (event) => {
    if ("prompt" in event) {
      prompted ??= replayId(event.prompt);
    }
  });
  pi.on("turn_end", ({ message: response }, ctx) => {
    if (
      response.role === "assistant" &&
      response.stopReason === "aborted" &&
      response.errorMessage === stopMarker
    ) {
      ctx.abort();
    }
  });
  const records = readScripts(readFileSync(env[scriptsKey] ?? "", "utf8"));
  if (records._tag === "None") {
    throw new Error("Replay provider requires a synthetic run script");
  }
  pi.registerProvider(replayModel.provider, {
    name: "Replay scripted provider",
    baseUrl: "scripted://offline",
    apiKey: "scripted-offline",
    api: "subagents-replay-script",
    models: [
      {
        id: replayModel.model,
        name: "Scripted",
        reasoning: false,
        input: ["text"],
        cost,
        contextWindow: 200_000,
        maxTokens: 8192,
      },
    ],
    streamSimple: streamScripts(
      new Map(records.value.map((script) => [script.id, script])),
      () => prompted,
    ),
  });
}
