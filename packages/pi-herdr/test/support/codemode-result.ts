import { Schema } from "effect";

const textItem = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });
const decodeCompletion = Schema.decodeUnknownSync(
  Schema.Struct({
    isError: Schema.Boolean,
    result: Schema.Struct({ content: Schema.Tuple([textItem, textItem]) }),
  }),
);
const events = Schema.is(
  Schema.Struct({ type: Schema.String, toolName: Schema.optionalKey(Schema.String) }),
);

export function isCodemodeEnd(event: unknown): boolean {
  return events(event) && event.type === "tool_execution_end" && event.toolName === "codemode";
}

export function readCodemodeResult(event: unknown) {
  const {
    isError,
    result: {
      content: [header, output],
    },
  } = decodeCompletion(event);
  const value: unknown = JSON.parse(output.text);
  return { isError, header: header.text, value };
}
