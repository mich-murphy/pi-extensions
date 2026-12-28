import { Option, Schema, SchemaGetter } from "effect";

function optional<S extends Schema.Constraint>(schema: S) {
  return Schema.optional(schema).pipe(
    Schema.decodeTo(Schema.optionalKey(schema), {
      decode: SchemaGetter.transformOptional((value) =>
        Option.flatMap(value, (field) =>
          field === undefined ? Option.none() : Option.some(field),
        ),
      ),
      encode: SchemaGetter.transform((value) => value),
    }),
  );
}

const Text = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.String,
  textSignature: optional(Schema.String),
});
const Image = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});
const Thinking = Schema.Struct({
  type: Schema.Literal("thinking"),
  thinking: Schema.String,
  thinkingSignature: optional(Schema.String),
  redacted: optional(Schema.Boolean),
});
const ToolCall = Schema.Struct({
  type: Schema.Literal("toolCall"),
  id: Schema.String,
  name: Schema.String,
  arguments: Schema.JsonObject,
  thoughtSignature: optional(Schema.String),
  namespace: optional(Schema.String),
  argumentsError: optional(Schema.String),
});
export const TextOrImages = Schema.mutable(Schema.Array(Schema.Union([Text, Image])));
export const AssistantContent = Schema.mutable(
  Schema.Array(Schema.Union([Text, Thinking, ToolCall])),
);
export const StopReason = Schema.Literals([
  "pending",
  "stop",
  "length",
  "toolUse",
  "error",
  "aborted",
  "deferred",
]);

const Tokens = {
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
};
export const Usage = Schema.Struct({
  ...Tokens,
  totalTokens: Schema.Finite,
  cost: Schema.Struct({
    ...Tokens,
    total: Schema.Finite,
    totalFromProvider: optional(Schema.Boolean),
  }),
  reasoning: optional(Schema.Finite),
  imageOutput: optional(Schema.Finite),
  cacheWrite1h: optional(Schema.Finite),
});
const diagnostic = <S extends Schema.Constraint>(details: S) =>
  Schema.Struct({
    type: Schema.String,
    timestamp: Schema.Finite,
    details: optional(details),
    error: optional(
      Schema.Struct({
        name: optional(Schema.String),
        message: Schema.String,
        stack: optional(Schema.String),
        code: optional(Schema.Union([Schema.String, Schema.Finite])),
      }),
    ),
  });
const Deferred = Schema.Struct({
  provider: Schema.String,
  modelId: Schema.String,
  api: Schema.String,
  id: Schema.String,
  expiresAt: optional(Schema.Finite),
  pollAfterMs: optional(Schema.Finite),
  data: optional(Schema.Json),
});
const nestedCalls = <S extends Schema.Constraint>(args: S) =>
  Schema.Struct({
    complete: Schema.Boolean,
    calls: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          arguments: optional(args),
          argumentsBytes: optional(Schema.Finite),
          status: Schema.Literals(["ok", "error", "unfinished"]),
          durationMs: optional(Schema.Finite),
          error: optional(Schema.String),
        }),
      ),
    ),
  });
export const assistantMetadata = <S extends Schema.Constraint>(details: S) => ({
  responseModel: optional(Schema.String),
  responseId: optional(Schema.String),
  providerThinkingLevel: optional(Schema.String),
  thinkingLevel: optional(
    Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  ),
  diagnostics: optional(Schema.mutable(Schema.Array(diagnostic(details)))),
  deferred: optional(Deferred),
  errorMessage: optional(Schema.String),
  rawStopReason: optional(Schema.String),
  endTurn: optional(Schema.Boolean),
  durationMs: optional(Schema.Finite),
});
export const toolMetadata = <S extends Schema.Constraint, A extends Schema.Constraint>(
  details: S,
  args: A,
) => ({
  details: optional(details),
  usage: optional(Usage),
  nestedCalls: optional(nestedCalls(args)),
  durationMs: optional(Schema.Finite),
});
