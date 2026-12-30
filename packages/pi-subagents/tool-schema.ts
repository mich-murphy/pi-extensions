import { Schema } from "effect";
import { Type } from "typebox";

export function toolSchema(schema: Schema.Constraint) {
  const { schema: root, definitions } = Schema.toJsonSchemaDocument(schema);
  return Type.Unsafe({
    ...root,
    ...(Object.keys(definitions).length > 0 && { $defs: definitions }),
  });
}
