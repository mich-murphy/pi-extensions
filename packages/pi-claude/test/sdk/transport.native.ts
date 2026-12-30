import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

export const dummyKey = "pi-offline-dummy";
export const bodyLimit = 1_048_576;

const block = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
  cache_control: z.unknown().optional(),
});
const blocks = z.array(block);
const tool = z.looseObject({ name: z.string(), cache_control: z.unknown().optional() });
const payload = z.looseObject({
  model: z.string(),
  max_tokens: z.number(),
  messages: z.array(z.object({ role: z.string(), content: z.union([blocks, z.string()]) })).min(1),
  system: z.union([blocks, z.string()]).optional(),
  tools: z.array(tool).optional(),
});
export type Wire = z.infer<typeof payload>;

export type LedgerRow = {
  query: number;
  method: "post" | "head" | "other";
  route: "messages" | "hello" | "other";
  auth: "dummy" | "absent" | "unexpected";
  size: "pending" | "bounded" | "oversized";
  outcome: "pending" | "accepted" | "warmup" | "malformed" | "unexpected" | "surplus" | "oversized";
};

export function ledger() {
  const rows: Array<LedgerRow> = [];
  const used = new Set<string>();
  let attempts = 0;
  return {
    rows,
    get attempts() {
      return attempts;
    },
    accept(
      query: number,
      hello: boolean,
      req: IncomingMessage,
      res: ServerResponse,
      serve: (body: Wire, req: IncomingMessage, res: ServerResponse) => void,
    ) {
      const method = { POST: "post", HEAD: "head" } as const;
      const verb = req.method === "POST" || req.method === "HEAD" ? method[req.method] : "other";
      const auxiliary = req.url === "/api/hello" ? "hello" : "other";
      const route = req.url?.split("?")[0] === "/v1/messages" ? "messages" : auxiliary;
      const keyHeader = req.headers["x-api-key"];
      const untrusted = keyHeader === undefined ? "absent" : "unexpected";
      const keyAuth = keyHeader === dummyKey ? "dummy" : untrusted;
      const auth = Object.hasOwn(req.headers, "authorization") ? "unexpected" : keyAuth;
      const row: LedgerRow = {
        query,
        method: verb,
        route,
        auth,
        size: "pending",
        outcome: "pending",
      };
      const overCapacity = ++attempts > 32;
      if (!overCapacity) {
        rows.push(row);
      }
      const eligible =
        query > 0 &&
        ((route === "messages" && verb === "post" && auth === "dummy") ||
          (hello && route === "hello" && verb === "head" && auth === "absent"));
      const key = `${query}:${route}`;
      const surplus = eligible && used.has(key);
      if (eligible) {
        used.add(key);
      }
      let bytes = 0;
      const chunks: Array<Buffer> = [];
      req.on("error", () => undefined);
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > bodyLimit) {
          row.size = "oversized";
          row.outcome = "oversized";
          req.destroy();
        } else if (!overCapacity && eligible && !surplus) {
          chunks.push(chunk);
        }
      });
      req.on("end", () => {
        row.size = "bounded";
        if (overCapacity || !eligible || surplus) {
          row.outcome = surplus ? "surplus" : "unexpected";
          res.writeHead(400).end();
        } else if (route === "hello" && bytes === 0) {
          row.outcome = "warmup";
          res.writeHead(204).end();
        } else {
          const parsed =
            route === "messages" ? parseBody(Buffer.concat(chunks).toString("utf8")) : undefined;
          if (parsed === undefined) {
            row.outcome = "malformed";
            res.writeHead(400).end();
          } else {
            row.outcome = "accepted";
            serve(parsed, req, res);
          }
        }
      });
    },
  };
}

function parseBody(text: string): Wire | undefined {
  try {
    return payload.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

export async function listen(
  log: ReturnType<typeof ledger>,
  query: number,
  hello: boolean,
  serve: Parameters<typeof log.accept>[4],
) {
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, (req, res) => {
    log.accept(query, hello, req, res, serve);
  });
  const ready = Promise.withResolvers<undefined>();
  server.once("error", ready.reject);
  server.listen(0, "127.0.0.1", () => {
    ready.resolve(undefined);
  });
  await ready.promise;
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("loopback bind failed");
  }
  return {
    url: `http://127.0.0.1:${addr.port}`,
    address: addr.address,
    close: async () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
