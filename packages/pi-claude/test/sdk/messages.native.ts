import type { ServerResponse } from "node:http";

export type Response = {
  readonly text?: ReadonlyArray<string>;
  readonly tools?: ReadonlyArray<{ id: string; name: string; json: ReadonlyArray<string> }>;
  readonly counts?: { input: number; read: number; write: number; output: number };
  readonly refusal?: string;
  readonly status?: 503 | 529;
};

export function reply(res: ServerResponse, model: string, query: number, response: Response) {
  const { status, refusal } = response;
  if (status !== undefined) {
    res.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: status === 503 ? "api_error" : "overloaded_error",
          message: "offline synthetic transient",
        },
      }),
    );
    return;
  }
  const { input, read, write, output } = response.counts ?? {
    input: 100,
    read: 0,
    write: 0,
    output: 20,
  };
  const ordinaryStop = response.tools === undefined ? "end_turn" : "tool_use";
  const stop_reason = refusal === undefined ? ordinaryStop : "refusal";
  res.writeHead(200, { "content-type": "text/event-stream" });
  const send = (type: string, fields: object = {}) =>
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
  send("message_start", {
    message: {
      type: "message",
      id: `msg-offline-${query}`,
      model,
      role: "assistant",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: input,
        output_tokens: 0,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
      },
    },
  });
  if (response.text !== undefined) {
    send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    for (const text of response.text) {
      send("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
    }
    send("content_block_stop", { index: 0 });
  }
  for (const [index, { name, id, json }] of (response.tools ?? []).entries()) {
    send("content_block_start", {
      index,
      content_block: { type: "tool_use", id, name, input: {} },
    });
    for (const partial_json of json) {
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json } });
    }
    send("content_block_stop", { index });
  }
  send("message_delta", {
    delta: {
      stop_reason,
      stop_sequence: null,
      ...(refusal === undefined
        ? null
        : { stop_details: { type: "refusal", category: refusal, explanation: null } }),
    },
    usage: { output_tokens: output },
  });
  send("message_stop");
  res.end();
}

export function split(text: string, at: number) {
  const cut = Math.min(at, text.length - 1);
  return [text.slice(0, cut), text.slice(cut)];
}
