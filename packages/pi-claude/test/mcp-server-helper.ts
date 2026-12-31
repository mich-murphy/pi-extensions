import { createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Schema } from "effect";
import { createDeferredPiTools } from "../sdk/deferred-tools";
import type { CatalogTool } from "../sdk/tool-catalog";

const listed = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      tools: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          inputSchema: Schema.Record(Schema.String, Schema.Json),
          _meta: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
        }),
      ),
    }),
  }),
);

export const jsonSchemaObject = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));

export function contractOf(schema: Readonly<Record<string, Schema.Json>>) {
  const { properties, required, additionalProperties, type, definitions } = schema;

  return { type, properties, required, additionalProperties, definitions };
}

export async function advertisedTools(
  source: ReadonlyArray<CatalogTool> | McpSdkServerConfigWithInstance,
) {
  const server =
    "instance" in source
      ? source
      : createSdkMcpServer({
          name: "pi",
          version: "0.1.0",
          tools: createDeferredPiTools(source),
          alwaysLoad: true,
        });

  const response = Promise.withResolvers<unknown>();

  const transport: Parameters<typeof server.instance.connect>[0] = {
    start: async () => undefined,
    close: async () => undefined,
    send: async (message) => {
      response.resolve(message);
    },
  };

  await server.instance.connect(transport);

  try {
    transport.onmessage?.({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

    return listed(await response.promise).result.tools.map(
      ({ name, inputSchema, _meta: meta }) => ({
        name,
        inputSchema,
        alwaysLoad: meta?.["anthropic/alwaysLoad"],
      }),
    );
  } finally {
    await server.instance.close();
  }
}
