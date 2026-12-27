import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { buffer } from "node:stream/consumers";
import { openAccounts } from "../server/accounts.ts";
import type { Identity } from "../server/accounts.ts";
import { createApp } from "../server/app.ts";
import { openBlobs } from "../server/blobs.ts";
import { openStore } from "../server/store.ts";
import { openTable } from "../server/table.ts";
import { openWorkflows } from "../server/workflows.ts";
import { WORKFLOW, startGitHub } from "./fake-github.ts";
import { startDatabase, startStorage } from "./local-aws.ts";

export const RUNNER_SECRET = "runner-secret";

function now(): number {
  return Date.now();
}

async function unusedProvider(): Promise<never> {
  throw new Error("These tests sign in without an identity provider.");
}

export async function startService() {
  const [database, storage, github] = await Promise.all([
    startDatabase(),
    startStorage(),
    startGitHub(),
  ]);
  const name = `service-${randomUUID()}`;
  await database.createTable(name);
  const table = openTable(database.client, name);
  const accounts = openAccounts({ table, now });
  const blobs = openBlobs(storage.client, storage.bucket);
  const store = openStore({ table, blobs, now, storageLimit: 1_000_000 });
  const failures: Array<string> = [];

  const sendRunnerToken = async (
    { headers, url = "" }: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const audience = new URL(url, "http://127.0.0.1").searchParams.get("audience") ?? "";
    const allowed = headers.authorization === `Bearer ${RUNNER_SECRET}`;
    response
      .writeHead(allowed ? 200 : 401, { "content-type": "application/json" })
      .end(JSON.stringify({ value: await github.sign(audience) }));
  };

  const answer = async (
    app: ReturnType<typeof createApp>,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const { headers, method = "GET", url = "/" } = request;
    const body = await buffer(request);
    const failing = failures.findIndex((path) => url.includes(path));

    if (failing !== -1) {
      failures.splice(failing, 1);
      response.writeHead(503).end();

      return;
    }

    const result = await app.request(
      new Request(`http://${headers.host ?? ""}${url}`, {
        method,
        headers: Object.entries(headers).map(([key, value]): [string, string] => [
          key,
          String(value),
        ]),
        ...(body.length === 0 ? null : { body }),
      }),
    );
    response.writeHead(result.status, Object.fromEntries(result.headers)).end(await result.text());
  };

  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;
  const app = createApp({
    origin: url,
    contentUrl: "https://content.example/live",
    accounts,
    store,
    provider: { start: unusedProvider, finish: unusedProvider },
    report: () => undefined,
    workflows: openWorkflows({ audience: url, fetch: github.fetch, workflows: [WORKFLOW] }),
  });
  server.on("request", (request, response) => {
    void (request.url?.startsWith("/runner-token") === true
      ? sendRunnerToken(request, response)
      : answer(app, request, response));
  });

  const signIn = async (person: Identity): Promise<string> => {
    await accounts.admit(person);

    return `__Host-session=${await accounts.openSession(person.id, "browser")}`;
  };

  return {
    url,
    github,

    browseAs: async (person: Identity) => {
      const cookie = await signIn(person);

      return {
        get: async (path: string): Promise<Response> =>
          fetch(`${url}${path}`, { headers: { cookie }, redirect: "manual" }),
        post: async (
          path: string,
          fields: Readonly<Record<string, string>>,
          origin = url,
        ): Promise<Response> =>
          fetch(`${url}${path}`, {
            method: "POST",
            headers: { cookie, origin },
            body: new URLSearchParams(fields),
            redirect: "manual",
          }),
      };
    },

    objects: storage.objects,

    failOnce: (path: string): void => {
      failures.push(path);
    },

    approveAs: async (person: Identity) => {
      const cookie = await signIn(person);

      return async (page: string): Promise<void> => {
        const granted = await fetch(`${url}/connect`, {
          method: "POST",
          headers: { cookie, origin: url },
          body: new URL(page).searchParams,
          redirect: "manual",
        });
        await fetch(granted.headers.get("location") ?? "");
      };
    },

    stop: async (): Promise<void> => {
      server.closeAllConnections();
      server.close();
      await Promise.all([database.stop(), storage.stop()]);
    },
  };
}
