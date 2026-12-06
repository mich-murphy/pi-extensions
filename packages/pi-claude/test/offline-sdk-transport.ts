import assert from "node:assert/strict";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { z } from "zod";

export const offlineApiKey = "pi-offline-dummy";
const bodyLimit = 1_048_576;
const ledgerLimit = 32;

export const attemptSchema = z.object({
  query: z.number(),
  method: z.enum(["post", "other"]),
  route: z.enum(["messages", "other"]),
  auth: z.enum(["dummy", "invalid"]),
  size: z.enum(["pending", "bounded", "oversized"]),
  outcome: z.enum(["incomplete", "accepted", "unexpected", "surplus", "malformed", "oversized"]),
});

type Attempt = z.infer<typeof attemptSchema>;

export type FixtureReply = (
  payload: z.infer<ReturnType<typeof z.json>>,
  response: ServerResponse,
) => void;

function classify(request: IncomingMessage, query: number): Attempt {
  return {
    query,
    method: request.method === "POST" ? "post" : "other",
    route: request.url?.split("?")[0] === "/v1/messages" ? "messages" : "other",
    auth:
      request.headers["x-api-key"] === offlineApiKey && request.headers.authorization === undefined
        ? "dummy"
        : "invalid",
    size: "pending",
    outcome: "incomplete",
  };
}

function readBody(
  request: IncomingMessage,
  response: ServerResponse,
  attempt: Attempt,
  reply: FixtureReply,
): void {
  const chunks: Array<Buffer> = [];
  let bytes = 0;

  request.on("data", (chunk: Buffer) => {
    bytes += chunk.length;

    if (bytes > bodyLimit) {
      attempt.size = "oversized";
      attempt.outcome = "oversized";
      request.destroy();
    } else {
      chunks.push(chunk);
    }
  });
  request.on("end", () => {
    if (attempt.outcome === "oversized") {
      return;
    }

    attempt.size = "bounded";

    if (attempt.outcome !== "incomplete") {
      response.writeHead(400).end();
      return;
    }

    try {
      const payload = z.json().parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      reply(payload, response);
      attempt.outcome = "accepted";
    } catch {
      attempt.outcome = "malformed";
      response.writeHead(400).end();
    }
  });
}

export async function startOfflineTransport(currentQuery: () => number, reply: FixtureReply) {
  const attempts: Array<Attempt> = [];
  const seen = new Set<number>();
  let count = 0;

  const server = createServer((request, response) => {
    const attempt = classify(request, currentQuery());
    count += 1;

    if (count > ledgerLimit) {
      response.writeHead(400).end();
      return;
    }

    attempts.push(attempt);

    if (
      attempt.method !== "post" ||
      attempt.route !== "messages" ||
      attempt.auth !== "dummy" ||
      attempt.query === 0
    ) {
      attempt.outcome = "unexpected";
    } else if (seen.has(attempt.query)) {
      attempt.outcome = "surplus";
    } else {
      seen.add(attempt.query);
    }
    readBody(request, response, attempt, reply);
  });

  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address !== null && typeof address !== "string");

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    report: () => ({ count, attempts }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
