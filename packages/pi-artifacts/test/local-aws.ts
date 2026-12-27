import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { S3Client } from "@aws-sdk/client-s3";
import { start } from "@extenddb/dev";
import { Schema } from "effect";
import { expect, vi } from "vitest";

const BUCKET = "artifacts-test";
const LIST_PAGE = 2;
const decodeSecretRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ SecretId: Schema.String })),
);

function xml(response: ServerResponse, body: string): void {
  response.writeHead(200, { "content-type": "application/xml" }).end(body);
}

function sendObject(
  object: Buffer | undefined,
  range: string | undefined,
  response: ServerResponse,
): void {
  const { from, to } = /^bytes=(?<from>\d+)-(?<to>\d*)$/u.exec(range ?? "")?.groups ?? {};

  if (object === undefined) {
    response.writeHead(404).end();
  } else if (from === undefined) {
    response.writeHead(200, { "content-length": object.length }).end(object);
  } else if (Number(from) >= object.length) {
    response
      .writeHead(416, { "content-type": "application/xml" })
      .end("<Error><Code>InvalidRange</Code></Error>");
  } else {
    const end = to === undefined || to === "" ? object.length : Number(to) + 1;
    const part = object.subarray(Number(from), end);
    response
      .writeHead(206, {
        "content-length": part.length,
        "content-range": `bytes ${from}-${Number(from) + part.length - 1}/${object.length}`,
      })
      .end(part);
  }
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  return `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}

export async function startSecrets(values: Readonly<Record<string, string>>) {
  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { SecretId } = decodeSecretRequest(await buffer(request).then(String));
    response
      .writeHead(200, { "content-type": "application/x-amz-json-1.1" })
      .end(JSON.stringify({ Name: SecretId, SecretString: values[SecretId] }));
  };
  const server = createServer((request, response) => {
    void answer(request, response);
  });

  return { endpoint: await listen(server), stop: async (): Promise<void> => close(server) };
}

export async function startStorage() {
  const objects = new Map<string, Buffer>();

  const put = (request: IncomingMessage, url: URL, key: string, body: Buffer): number => {
    const { headers } = request;
    const signed = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
    const checksum = createHash("sha256").update(body).digest("base64");
    const conditions = ["content-length", "content-type", "if-none-match", "x-amz-checksum-sha256"];

    if (conditions.some((name) => !signed.includes(name) || headers[name] === undefined)) {
      return 403;
    }

    if (headers["x-amz-checksum-sha256"] !== checksum) {
      return 400;
    }

    if (objects.has(key)) {
      return 412;
    }

    objects.set(key, body);

    return 200;
  };

  const list = (url: URL): string => {
    const prefix = url.searchParams.get("prefix") ?? "";
    const after = url.searchParams.get("continuation-token") ?? "";
    const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && key > after);
    const page = keys.toSorted().slice(0, LIST_PAGE);
    const more = keys.length > page.length;
    const contents = page.map(
      (key) => `<Contents><Key>${key}</Key><Size>${objects.get(key)?.length}</Size></Contents>`,
    );

    return `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}${contents.join("")}</ListBucketResult>`;
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "", "http://127.0.0.1");
    const key = decodeURIComponent(url.pathname.slice(BUCKET.length + 2));
    const body = await buffer(request);

    if (request.method === "PUT") {
      response.writeHead(put(request, url, key, body)).end();
    } else if (request.method === "POST") {
      for (const [, found = ""] of body.toString("utf8").matchAll(/<Key>(?<key>[^<]+)<\/Key>/gu)) {
        objects.delete(found);
      }

      xml(response, "<DeleteResult></DeleteResult>");
    } else if (key === "") {
      xml(response, list(url));
    } else {
      sendObject(objects.get(key), request.headers.range, response);
    }
  };

  const server = createServer((request, response) => {
    void answer(request, response);
  });
  const endpoint = await listen(server);

  return {
    bucket: BUCKET,
    endpoint,
    objects,
    client: new S3Client({
      endpoint,
      forcePathStyle: true,
      region: "us-east-1",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    }),
    stop: async (): Promise<void> => close(server),
  };
}

export async function startDatabase() {
  const server = await start({ memory: true });
  const client = new DynamoDBClient({
    endpoint: server.endpoint,
    region: server.region,
    credentials: server.credentials,
  });

  return {
    client,
    endpoint: server.endpoint,
    region: server.region,
    credentials: server.credentials,
    createTable: async (name: string): Promise<void> => {
      await client.send(
        new CreateTableCommand({
          TableName: name,
          BillingMode: "PAY_PER_REQUEST",
          AttributeDefinitions: [
            { AttributeName: "pk", AttributeType: "S" },
            { AttributeName: "sk", AttributeType: "S" },
            { AttributeName: "kind", AttributeType: "S" },
            { AttributeName: "updatedAt", AttributeType: "N" },
          ],
          KeySchema: [
            { AttributeName: "pk", KeyType: "HASH" },
            { AttributeName: "sk", KeyType: "RANGE" },
          ],
          GlobalSecondaryIndexes: [
            {
              IndexName: "byKind",
              KeySchema: [
                { AttributeName: "kind", KeyType: "HASH" },
                { AttributeName: "updatedAt", KeyType: "RANGE" },
              ],
              Projection: { ProjectionType: "KEYS_ONLY" },
            },
          ],
        }),
      );
      await vi.waitFor(
        async () => {
          const { Table } = await client.send(new DescribeTableCommand({ TableName: name }));
          expect(Table?.TableStatus).toBe("ACTIVE");
        },
        { timeout: 20_000, interval: 100 },
      );
    },
    stop: async (): Promise<void> => {
      client.destroy();
      await server.stop();
    },
  };
}
