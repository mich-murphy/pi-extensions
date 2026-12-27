import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { Schema } from "effect";

const WAIT_MS = 300_000;
const SECRET_BYTES = 32;
const CODE = /^[\w-]{43}$/u;
const HEADERS = {
  "cache-control": "no-store",
  connection: "close",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "content-type": "text/plain; charset=utf-8",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const decodeToken = Schema.decodeUnknownSync(
  Schema.Struct({ token: Schema.String.check(Schema.isPattern(CODE)) }),
);

function newSecret(): string {
  return randomBytes(SECRET_BYTES).toString("base64url");
}

function readCode(request: IncomingMessage, host: string, state: string): string | undefined {
  const url = URL.parse(request.url ?? "", `http://${host}`);
  const code = url?.searchParams.get("code") ?? "";
  const expected =
    request.method === "GET" &&
    request.headers.host === host &&
    url?.pathname === "/callback" &&
    url.searchParams.get("state") === state;

  return expected && CODE.test(code) ? code : undefined;
}

export async function requestToken(
  endpoint: string,
  proof: object,
  signal: AbortSignal,
): Promise<string> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(proof),
    redirect: "error",
    signal,
  });

  if (!response.ok) {
    throw new Error(`The artifacts service refused the sign-in with status ${response.status}.`);
  }

  return decodeToken(await response.json()).token;
}

export async function connectPi(
  url: string,
  openPage: (page: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const verifier = newSecret();
  const state = newSecret();
  const timeout = AbortSignal.timeout(WAIT_MS);
  const stop = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const { promise, reject, resolve } = Promise.withResolvers<string>();
  let host = "";
  const server = createServer((request, response) => {
    const code = readCode(request, host, state);

    if (code === undefined) {
      response.writeHead(400, HEADERS).end("This is not the sign-in that Pi is waiting for.\n");
    } else {
      response.writeHead(200, HEADERS).end("Go back to Pi. You can close this tab.\n");
      resolve(code);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  host = `127.0.0.1:${port}`;
  stop.addEventListener(
    "abort",
    () => {
      reject(new Error("Sign-in was cancelled, or took longer than 5 minutes."));
    },
    { once: true },
  );
  const query = new URLSearchParams({
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    port: String(port),
    state,
  });

  try {
    const [code] = await Promise.all([promise, openPage(`${url}/connect?${query.toString()}`)]);

    return await requestToken(`${url}/api/token`, { code, verifier }, stop);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
