import type { ServerResponse } from "node:http";
import type { Schema } from "effect";

export type SseBlock =
  | { readonly kind: "text"; readonly parts: ReadonlyArray<string> }
  | { readonly kind: "tool"; readonly name: string; readonly parts: ReadonlyArray<string> };

export type SseResponse = {
  readonly serial: number;
  readonly model: string;
  readonly stop: "tool_use" | "end_turn" | "max_tokens" | "refusal";
  readonly refusalCategory?: string;
  readonly blocks: ReadonlyArray<SseBlock>;
  readonly usage?: {
    readonly input: number;
    readonly output: number;
    readonly read: number;
    readonly write: number;
  };
};

export function splitAt(value: string, index: number): ReadonlyArray<string> {
  const position = Math.min(index, value.length - 1);

  return [value.slice(0, position), value.slice(position)];
}

function emitMessageStart(
  emit: (type: string, data: Readonly<Record<string, Schema.Json>>) => void,
  serial: number,
  model: string,
  usage: SseResponse["usage"],
): void {
  emit("message_start", {
    message: {
      id: `offline-${serial}`,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: usage?.input ?? 100,
        output_tokens: 0,
        cache_read_input_tokens: usage?.read ?? 0,
        cache_creation_input_tokens: usage?.write ?? 0,
      },
    },
  });
}

export function replySse(
  response: ServerResponse,
  { serial, model, stop, refusalCategory, blocks, usage }: SseResponse,
): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  function emit(type: string, data: Readonly<Record<string, Schema.Json>>): void {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }

  emitMessageStart(emit, serial, model, usage);
  for (const [index, block] of blocks.entries()) {
    if (block.kind === "text") {
      emit("content_block_start", { index, content_block: { type: "text", text: "" } });
    } else {
      emit("content_block_start", {
        index,
        content_block: {
          type: "tool_use",
          id: `call-${serial}-${index}`,
          name: block.name,
          input: {},
        },
      });
    }

    for (const part of block.parts) {
      const delta =
        block.kind === "text"
          ? { type: "text_delta", text: part }
          : { type: "input_json_delta", partial_json: part };
      emit("content_block_delta", { index, delta });
    }

    emit("content_block_stop", { index });
  }

  emit("message_delta", {
    delta: {
      stop_reason: stop,
      stop_sequence: null,
      ...(refusalCategory !== undefined && {
        stop_details: { type: "refusal", category: refusalCategory, explanation: null },
      }),
    },
    usage: { output_tokens: usage?.output ?? 20 },
  });
  emit("message_stop", {});
  response.end();
}
