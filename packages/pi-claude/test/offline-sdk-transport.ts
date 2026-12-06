import assert from "node:assert/strict";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { z } from "zod";

export const offlineApiKey = "pi-offline-dummy";
const bodyLimit = 1_048_576;
const ledgerLimit = 32;

export const attemptSchema = z.object({
  query: z.number(),
  method: z.enum(["post", "head", "other"]),
  route: z.enum(["messages", "hello", "other"]),
  auth: z.enum(["dummy", "absent", "invalid"]),
  size: z.enum(["pending", "empty", "bounded", "oversized"]),
  outcome: z.enum([
    "incomplete",
    "accepted",
    "warmup",
    "unexpected",
    "surplus",
    "malformed",
    "oversized",
  ]),
});

type Attempt = z.infer<typeof attemptSchema>;

export type FixtureReply = (
  payload: z.infer<ReturnType<typeof z.json>>,
  response: ServerResponse,
  headers: IncomingHttpHeaders,
) => void;

function routeOf(url: string | undefined): Attempt["route"] {
  if (url === "/api/hello") {
    return "hello";
  }

  return url?.split("?")[0] === "/v1/messages" ? "messages" : "other";
}

function classifyAuth(request: IncomingMessage): Attempt["auth"] {
  if (request.headers.authorization !== undefined) {
    return "invalid";
  }

  const key = request.headers["x-api-key"];

  if (key === undefined) {
    return "absent";
  }

  return key === offlineApiKey ? "dummy" : "invalid";
}

function classify(request: IncomingMessage, query: number): Attempt {
  const otherMethod = request.method === "HEAD" ? "head" : "other";

  return {
    query,
    method: request.method === "POST" ? "post" : otherMethod,
    route: routeOf(request.url),
    auth: classifyAuth(request),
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

    attempt.size = bytes === 0 ? "empty" : "bounded";

    if (attempt.outcome !== "incomplete") {
      response.writeHead(400).end();
      return;
    }

    if (attempt.route === "hello") {
      attempt.outcome = bytes === 0 ? "warmup" : "malformed";
      response.writeHead(bytes === 0 ? 204 : 400).end();
      return;
    }

    try {
      const payload = z.json().parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      reply(payload, response, request.headers);
      attempt.outcome = "accepted";
    } catch {
      attempt.outcome = "malformed";
      response.writeHead(400).end();
    }
  });
}

export type Traffic = "messages-only" | "messages-with-hello";

function expectedAttempt(attempt: Attempt, traffic: Traffic): boolean {
  if (attempt.query === 0) {
    return false;
  }

  if (traffic === "messages-with-hello" && attempt.route === "hello") {
    return attempt.method === "head" && attempt.auth === "absent";
  }

  return attempt.route === "messages" && attempt.method === "post" && attempt.auth === "dummy";
}

export async function startOfflineTransport(
  currentQuery: () => number,
  reply: FixtureReply,
  traffic: Traffic = "messages-only",
) {
  const attempts: Array<Attempt> = [];
  const seen = new Set<string>();
  let count = 0;

  const server = createServer((request, response) => {
    const attempt = classify(request, currentQuery());
    count += 1;

    if (count > ledgerLimit) {
      response.writeHead(400).end();
      return;
    }

    attempts.push(attempt);

    const key = `${attempt.query}:${attempt.route}`;
    if (!expectedAttempt(attempt, traffic)) {
      attempt.outcome = "unexpected";
    } else if (seen.has(key)) {
      attempt.outcome = "surplus";
    } else {
      seen.add(key);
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
