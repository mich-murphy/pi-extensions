import { appendFileSync } from "node:fs";
import { Schema } from "effect";
import { wireLines } from "./wire-lines.ts";

const [name, log] = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]))(
  process.argv.slice(2),
);
const decode = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
      method: Schema.String,
      params: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String) })),
    }),
  ),
);
appendFileSync(log, `mcp:${process.pid}\n`);
const tools = ["ping", "pong"].map((tool) => ({
  name: tool,
  description: `Local ${tool}`,
  inputSchema: { type: "object", properties: {} },
}));
for await (const line of wireLines(process.stdin)) {
  const { id, method, params } = decode(line);
  if (id === undefined) {
    continue;
  }
  let result;
  switch (method) {
    case "initialize": {
      result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name, version: "0.1" },
      };
      break;
    }
    case "tools/list": {
      result = { tools };
      break;
    }
    case "tools/call": {
      appendFileSync(log, `mcp-call:${name}:${params?.name}\n`);
      result = { content: [{ type: "text", text: `local ${name} ${params?.name}` }] };
      break;
    }
    default: {
      result = {};
    }
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
