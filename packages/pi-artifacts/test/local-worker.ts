import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import type { Bundle } from "../bundle.ts";
import type { Config } from "../config.ts";
import type { Bucket, Environment } from "../worker/handler.ts";
import workerEntry from "../worker/index.ts";

const TOKEN = "t".repeat(43);

const TOKEN_SHA256 = createHash("sha256").update(TOKEN).digest("hex");

function workerModule(name: string) {
  const path = fileURLToPath(new URL(`../worker/${name}`, import.meta.url));

  return { type: "esm" as const, contents: stripTypeScriptTypes(readFileSync(path, "utf8")) };
}

async function answer(
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  environment: Environment,
): Promise<void> {
  const chunks: Array<Uint8Array> = [];

  for await (const chunk of incoming) {
    chunks.push(Buffer.from(chunk));
  }

  const method = incoming.method ?? "GET";
  const headers = Object.entries(incoming.headers).map(([name, value]): [string, string] => [
    name,
    String(value),
  ]);
  const response = await workerEntry.fetch(
    new Request(`http://${incoming.headers.host ?? ""}${incoming.url ?? ""}`, {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? null : Buffer.concat(chunks),
    }),
    environment,
  );
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

async function serveInNode(environment: Environment) {
  const server = createServer((incoming, outgoing) => {
    void answer(incoming, outgoing, environment).catch((error: unknown) => {
      outgoing.writeHead(500).end(String(error));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();

  if (address === null || typeof address === "string") {
    throw new Error("Expected a TCP port");
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

export async function startWorker(host: "workerd" | "node" = "workerd") {
  const miniflare = new Miniflare({
    workers: [
      {
        config: {
          name: "pi-artifacts",
          compatibilityDate: "2026-11-01",
          manifest: {
            mainModule: "index.ts",
            modules: {
              "index.ts": workerModule("index.ts"),
              "handler.ts": workerModule("handler.ts"),
            },
          },
          env: {
            BUCKET: { type: "r2", name: "pi-artifacts" },
            TOKEN_SHA256: { type: "text", value: TOKEN_SHA256 },
          },
        },
      },
    ],
  });
  const { origin } = await miniflare.ready;
  const stored = await miniflare.getR2Bucket("BUCKET");
  const bucket: Bucket = {
    get: async (key) => {
      const object = await stored.get(key);

      if (object === null) {
        return null;
      }

      const text = await object.text();

      return {
        body: new Blob([text]).stream(),
        etag: object.etag,
        httpEtag: object.httpEtag,
        httpMetadata: { contentType: object.httpMetadata?.contentType ?? "" },
        text: async () => text,
      };
    },
    put: async (key, value, options) => stored.put(key, await new Response(value).text(), options),
    list: async (options) => stored.list(options),
    delete: async (keys) => stored.delete(keys),
  };

  const environment: Environment = { BUCKET: bucket, TOKEN_SHA256 };
  const node = host === "node" ? await serveInNode(environment) : undefined;
  const config: Config = { version: 1, url: node?.url ?? origin, token: TOKEN };

  return {
    config,
    environment,
    keys: async () => {
      const { objects } = await stored.list();

      return objects.map((object) => object.key);
    },
    stop: async () => {
      node?.close();
      await miniflare.dispose();
    },
  };
}

export function textBundle(files: Readonly<Record<string, string>>, entry = "index.html"): Bundle {
  const contents = Object.entries(files).map(([path, text]) => ({
    path,
    type: path.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    bytes: new TextEncoder().encode(text),
  }));

  return { title: "Report", entry, files: contents, bytes: 10, skipped: [] };
}
