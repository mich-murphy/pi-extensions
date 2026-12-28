import { TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  paginateQuery,
} from "@aws-sdk/lib-dynamodb";
import type { TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import { Effect, Schedule, Schema } from "effect";
import { ArtifactError } from "./model.ts";
import type { StoredFile, Upload } from "./model.ts";

const INDEX = "byKind";
const RETRIES = 6;
const ALL_PAGE = 100;
const TRANSACTION_ITEMS = 100;
const UNFINISHED = "DynamoDB did not return every record.";
const RETRYABLE = new Set(["TransactionConflict", "ThrottlingError"]);

export type Kind = "artifact" | "upload" | "person";
export type Key = { readonly pk: string; readonly sk: string };
export type Write = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

export type Values = Readonly<
  Record<
    string,
    | string
    | number
    | boolean
    | ReadonlyArray<string>
    | ReadonlyArray<StoredFile>
    | NonNullable<Upload["settings"]>
  >
>;

export type Condition = { readonly when: string; readonly values?: Values };
export type Change = Partial<Condition> & { readonly set?: Values; readonly add?: Values };

const Cursor = Schema.fromJsonString(
  Schema.Struct({
    pk: Schema.String,
    sk: Schema.String,
    kind: Schema.String,
    updatedAt: Schema.Int,
  }),
);
const decodeCursor = Schema.decodeUnknownSync(Cursor);
const decodeKeys = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ pk: Schema.String, sk: Schema.String })),
);

export type Table = ReturnType<typeof openTable>;

export async function readAll(
  table: Table,
  kind: Kind,
  cursor?: string,
): Promise<ReadonlyArray<unknown>> {
  const page = await table.readPage(kind, ALL_PAGE, cursor);

  return page.cursor === undefined
    ? page.items
    : [...page.items, ...(await readAll(table, kind, page.cursor))];
}

function parseCursor(cursor: string): typeof Cursor.Type {
  try {
    return decodeCursor(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new ArtifactError("invalid", "The page cursor is not valid.");
  }
}

function namesIn(expression: string): Record<string, string> {
  return Object.fromEntries(
    [...expression.matchAll(/#(?<name>\w+)/gu)].map(([placeholder, name = ""]) => [
      placeholder,
      name,
    ]),
  );
}

function placeholders(values: Values, prefix: string): Values {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [`:${prefix}${name}`, value]),
  );
}

function clause(verb: string, values: Values, join: (name: string) => string): string {
  const names = Object.keys(values);

  return names.length === 0 ? "" : `${verb} ${names.map((name) => join(name)).join(", ")} `;
}

function reasonsFor(error: unknown): ReadonlyArray<string> {
  return error instanceof TransactionCanceledException
    ? (error.CancellationReasons ?? []).map(({ Code = "" }) => Code)
    : [];
}

export function openTable(client: DynamoDBClient, name: string) {
  const db = DynamoDBDocumentClient.from(client);

  const transact = async (writes: ReadonlyArray<Write>): Promise<boolean> => {
    try {
      await Effect.runPromise(
        Effect.tryPromise({
          try: async () => db.send(new TransactWriteCommand({ TransactItems: [...writes] })),
          catch: (error) => error,
        }).pipe(
          Effect.retry({
            while: (error) => reasonsFor(error).some((reason) => RETRYABLE.has(reason)),
            schedule: Schedule.exponential("25 millis").pipe(Schedule.jittered),
            times: RETRIES,
          }),
        ),
      );

      return true;
    } catch (error) {
      const reasons = reasonsFor(error);

      if (
        reasons.includes("ConditionalCheckFailed") &&
        !reasons.some((reason) => RETRYABLE.has(reason))
      ) {
        return false;
      }

      throw error;
    }
  };

  const readCurrent = async (keys: ReadonlyArray<Key>): Promise<ReadonlyArray<unknown>> => {
    const found = new Map<string, unknown>();
    let wanted = keys;

    const readRest = async (): Promise<void> => {
      const { Responses = {}, UnprocessedKeys = {} } = await db.send(
        new BatchGetCommand({
          RequestItems: { [name]: { Keys: [...wanted], ConsistentRead: true } },
        }),
      );
      const items: ReadonlyArray<unknown> = Responses[name] ?? [];

      for (const [index, { pk, sk }] of decodeKeys(items).entries()) {
        found.set(`${pk} ${sk}`, items[index]);
      }

      wanted = decodeKeys(UnprocessedKeys[name]?.Keys ?? []);

      if (wanted.length > 0) {
        throw new Error(UNFINISHED);
      }
    };

    if (wanted.length > 0) {
      await Effect.runPromise(
        Effect.tryPromise({ try: readRest, catch: (error) => error }).pipe(
          Effect.retry({
            while: (error) => error instanceof Error && error.message === UNFINISHED,
            schedule: Schedule.exponential("25 millis").pipe(Schedule.jittered),
            times: RETRIES,
          }),
        ),
      );
    }

    return keys.flatMap(({ pk, sk }) => {
      const item = found.get(`${pk} ${sk}`);

      return item === undefined ? [] : [item];
    });
  };

  return {
    transact,

    read: async <T>(key: Key, decode: (item: unknown) => T): Promise<T | undefined> => {
      const { Item } = await db.send(
        new GetCommand({ TableName: name, Key: key, ConsistentRead: true }),
      );

      return Item === undefined ? undefined : decode(Item);
    },

    take: async <T>(key: Key, decode: (item: unknown) => T): Promise<T | undefined> => {
      const { Attributes } = await db.send(
        new DeleteCommand({ TableName: name, Key: key, ReturnValues: "ALL_OLD" }),
      );

      return Attributes === undefined ? undefined : decode(Attributes);
    },

    readChildren: async (pk: string, prefix: string): Promise<ReadonlyArray<unknown>> => {
      const items: Array<unknown> = [];

      for await (const { Items = [] } of paginateQuery(
        { client: db },
        {
          TableName: name,
          ConsistentRead: true,
          ScanIndexForward: false,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
        },
      )) {
        items.push(...Items);
      }

      return items;
    },

    readPage: async (kind: Kind, limit: number, cursor: string | undefined) => {
      const { Items = [], LastEvaluatedKey } = await db.send(
        new QueryCommand({
          TableName: name,
          IndexName: INDEX,
          Limit: limit,
          ScanIndexForward: false,
          KeyConditionExpression: "kind = :kind",
          ExpressionAttributeValues: { ":kind": kind },
          ...(cursor === undefined
            ? null
            : {
                ExclusiveStartKey: parseCursor(cursor),
              }),
        }),
      );
      const items = await readCurrent(decodeKeys(Items));

      return {
        items,
        cursor:
          LastEvaluatedKey === undefined
            ? undefined
            : Buffer.from(JSON.stringify(LastEvaluatedKey)).toString("base64url"),
      };
    },

    removeChildren: async (parent: Key): Promise<void> => {
      const batches: Array<ReadonlyArray<Key>> = [];

      for await (const { Items = [] } of paginateQuery(
        { client: db },
        {
          TableName: name,
          ConsistentRead: true,
          Limit: TRANSACTION_ITEMS,
          ProjectionExpression: "pk, sk",
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": parent.pk },
        },
      )) {
        batches.push(decodeKeys(Items).filter(({ sk }) => sk !== parent.sk));
      }

      await Promise.all(
        batches.map(async (batch) =>
          batch.length === 0
            ? undefined
            : transact(batch.map((key) => ({ Delete: { TableName: name, Key: key } }))),
        ),
      );
    },

    create: (key: Key, item: Values): Write => ({
      Put: {
        TableName: name,
        Item: { ...item, ...key },
        ConditionExpression: "attribute_not_exists(pk)",
      },
    }),

    change: (key: Key, { add = {}, set = {}, values = {}, when = "" }: Change): Write => {
      const expression = `${clause("SET", set, (field) => `#${field} = :set_${field}`)}${clause("ADD", add, (field) => `#${field} :add_${field}`)}`;

      return {
        Update: {
          TableName: name,
          Key: key,
          UpdateExpression: expression,
          ...(when === "" ? null : { ConditionExpression: when }),
          ExpressionAttributeNames: namesIn(`${expression}${when}`),
          ExpressionAttributeValues: {
            ...placeholders(values, ""),
            ...placeholders(set, "set_"),
            ...placeholders(add, "add_"),
          },
        },
      };
    },

    remove: (key: Key, { values = {}, when }: Condition): Write => ({
      Delete: {
        TableName: name,
        Key: key,
        ConditionExpression: when,
        ExpressionAttributeNames: namesIn(when),
        ExpressionAttributeValues: placeholders(values, ""),
      },
    }),
  };
}
