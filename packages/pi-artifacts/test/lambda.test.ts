import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import type { LambdaEvent } from "@hono/aws-lambda";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import type { handler as AppHandler } from "../server/lambda/app.ts";
import type { handler as CleanupHandler } from "../server/lambda/cleanup.ts";
import type { handler as ContentHandler } from "../server/lambda/content.ts";
import { openServices } from "../server/services.ts";
import { WORKFLOW } from "./fake-github.ts";
import { CLIENT_ID, CLIENT_SECRET, startProvider } from "./fake-provider.ts";
import { startDatabase, startSecrets, startStorage } from "./local-aws.ts";

const APP_HOST = "artifacts.acme.example";
const CONTENT_HOST = "abc.execute-api.example";
const TENANT = "11111111-2222-3333-4444-555555555555";
const TABLE = "lambda";
const SETUP_TIMEOUT_MS = 30_000;
const SETTINGS = {
  appOrigin: `https://${APP_HOST}`,
  contentUrl: `https://${CONTENT_HOST}/live`,
  table: TABLE,
  bucket: "artifacts-test",
  storageLimit: 1_000_000,
  clientId: CLIENT_ID,
  clientSecretId: "sign-in",
  directory: { kind: "entra", tenant: TENANT },
  workflows: [WORKFLOW],
};
const CONTEXT = {
  callbackWaitsForEmptyEventLoop: false,
  functionName: "artifacts",
  functionVersion: "1",
  invokedFunctionArn: "arn",
  memoryLimitInMB: "512",
  awsRequestId: "request",
  logGroupName: "group",
  logStreamName: "stream",
  getRemainingTimeInMillis: () => 1000,
};

type RestEvent = Extract<LambdaEvent, { resource: string }>;
type Sent = { readonly headers?: Readonly<Record<string, string>>; readonly body?: string };
type StreamHandler = (event: unknown, output: Writable, context: unknown) => Promise<void>;

const decodeBuffered = Schema.decodeUnknownSync(
  Schema.Struct({
    statusCode: Schema.Int,
    body: Schema.String,
    multiValueHeaders: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  }),
);
const decodeStreamed = Schema.decodeUnknownSync(
  Schema.Struct({
    statusCode: Schema.Int,
    headers: Schema.Record(Schema.String, Schema.String),
    cookies: Schema.Array(Schema.String),
    body: Schema.String,
  }),
);
const decodeStarted = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      artifactId: Schema.String,
      uploadId: Schema.String,
      uploads: Schema.Array(
        Schema.Struct({ url: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }),
      ),
    }),
  ),
);

let root = "";
let database: Awaited<ReturnType<typeof startDatabase>>;
let storage: Awaited<ReturnType<typeof startStorage>>;
let secrets: Awaited<ReturnType<typeof startSecrets>>;
let provider: Awaited<ReturnType<typeof startProvider>>;
let app: { readonly handler: typeof AppHandler };
let content: { readonly handler: typeof ContentHandler };
let cleanup: { readonly handler: typeof CleanupHandler };

function eventFor(host: string, method: string, target: string, sent: Sent = {}): RestEvent {
  const { pathname, searchParams } = new URL(target, `https://${host}`);
  const headers = { Host: host, ...sent.headers };

  return {
    version: "1.0",
    resource: "/{proxy+}",
    httpMethod: method,
    path: pathname,
    headers,
    multiValueHeaders: Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [name, [value]]),
    ),
    multiValueQueryStringParameters: Object.fromEntries(
      [...searchParams.keys()].map((name) => [name, searchParams.getAll(name)]),
    ),
    body: sent.body ?? null,
    isBase64Encoded: false,
    requestContext: {
      accountId: "1",
      apiId: "abc",
      authorizer: {},
      domainName: host,
      domainPrefix: "abc",
      extendedRequestId: "1",
      httpMethod: method,
      identity: { sourceIp: "127.0.0.1", userAgent: "test" },
      path: `/live${pathname}`,
      protocol: "HTTP/1.1",
      requestId: "1",
      requestTime: "",
      requestTimeEpoch: 0,
      resourcePath: "/{proxy+}",
      stage: "live",
    },
  };
}

async function sendApp(method: string, target: string, sent: Sent = {}) {
  const result = decodeBuffered(
    await app.handler(eventFor(APP_HOST, method, target, sent), CONTEXT),
  );
  const headers = new Headers(
    Object.entries(result.multiValueHeaders).flatMap(([name, values]) =>
      values.map((value): [string, string] => [name, value]),
    ),
  );

  return {
    status: result.statusCode,
    body: result.body,
    location: headers.get("location") ?? "",
    cookies: headers.getSetCookie(),
  };
}

async function sendContent(
  target: string,
  headers: Readonly<Record<string, string>> = {},
  host = CONTENT_HOST,
) {
  const event = eventFor(host, "GET", target, { headers });

  return decodeStreamed(await content.handler(event, CONTEXT, () => undefined));
}

function pairIn(cookies: ReadonlyArray<string>, name: string): string {
  const cookie = cookies.find((value) => value.startsWith(`${name}=`)) ?? "";

  return cookie.split(";", 1).join("");
}

function frameIn(page: string): { readonly host: string; readonly ticket: string } {
  const { host = "", ticket = "" } =
    /src="https:\/\/(?<host>[^/"]+)(?:\/live)?(?<ticket>\/t\/[\w-]{43})"/u.exec(page)?.groups ?? {};

  return { host, ticket };
}

function stubStreaming(): void {
  const heads = new WeakMap<Writable, object>();
  vi.stubGlobal("awslambda", {
    HttpResponseStream: {
      from: (output: Writable, head: object) => {
        heads.set(output, head);

        return output;
      },
    },
    streamifyResponse: (run: StreamHandler) => async (event: unknown, context: unknown) => {
      const chunks: Array<Uint8Array> = [];
      const output = new Writable({
        write: (chunk: Uint8Array, _encoding, done) => {
          chunks.push(chunk);
          done();
        },
      });
      await run(event, output, context);

      return { ...heads.get(output), body: Buffer.concat(chunks).toString("utf8") };
    },
  });
}

async function loadFunctions(contentUrl: string): Promise<void> {
  writeFileSync(join(root, "settings.json"), JSON.stringify({ ...SETTINGS, contentUrl }));
  vi.resetModules();
  [app, content, cleanup] = await Promise.all([
    import("../server/lambda/app.ts"),
    import("../server/lambda/content.ts"),
    import("../server/lambda/cleanup.ts"),
  ]);
}

async function signIn(): Promise<string> {
  const started = await sendApp("GET", "/sign-in");
  const callback = provider.approve(started.location, {
    tid: TENANT,
    oid: randomUUID(),
    name: "Sam",
    roles: ["Member"],
    acct: 0,
  });
  const finished = await sendApp("GET", callback, {
    headers: { Cookie: pairIn(started.cookies, "__Host-signin") },
  });

  return pairIn(finished.cookies, "__Host-session");
}

describe("the Lambda functions", () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "pi-artifacts-lambda-"));
    writeFileSync(join(root, "mermaid-13.0.0.min.js"), "mermaid");
    [database, storage, secrets, provider] = await Promise.all([
      startDatabase(),
      startStorage(),
      startSecrets({ "sign-in": CLIENT_SECRET }),
      startProvider(`https://login.microsoftonline.com/${TENANT}/v2.0`),
    ]);
    await database.createTable(TABLE);

    for (const [name, value] of Object.entries({
      LAMBDA_TASK_ROOT: root,
      AWS_PROFILE: undefined,
      AWS_CONFIG_FILE: join(root, "none"),
      AWS_SHARED_CREDENTIALS_FILE: join(root, "none"),
      AWS_REGION: database.region,
      AWS_ACCESS_KEY_ID: database.credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: database.credentials.secretAccessKey,
      AWS_SESSION_TOKEN: undefined,
      AWS_ENDPOINT_URL_DYNAMODB: database.endpoint,
      AWS_ENDPOINT_URL_S3: storage.endpoint,
      AWS_ENDPOINT_URL_SECRETS_MANAGER: secrets.endpoint,
    })) {
      vi.stubEnv(name, value);
    }

    stubStreaming();
    await loadFunctions(SETTINGS.contentUrl);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all([database.stop(), storage.stop(), secrets.stop()]);
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    ["one shared address", SETTINGS.contentUrl, /^abc\.execute-api\.example$/u],
    ["an address for each artifact", "https://*.view.example", /^[\da-f]{32}\.view\.example$/u],
  ])("sign in, publish and view at %s through REST API events", async (_name, url, hosts) => {
    onTestFinished(async () => loadFunctions(SETTINGS.contentUrl));
    await loadFunctions(url);
    const network = globalThis.fetch;
    vi.stubGlobal("fetch", provider.fetch);
    const Cookie = await signIn();
    vi.stubGlobal("fetch", network);
    expect(Cookie).toMatch(/^__Host-session=[\w-]{43}$/u);

    const text = "# Héllo";
    const headers = { Cookie, Origin: SETTINGS.appOrigin, "Content-Type": "application/json" };
    const created = await sendApp("POST", "/api/uploads", {
      headers,
      body: JSON.stringify({
        target: { title: "Plan", visibility: "private", lifetimeDays: 30 },
        entry: "a b/é.md",
        notes: "",
        files: [
          {
            path: "a b/é.md",
            type: "text/markdown",
            bytes: Buffer.byteLength(text),
            sha256: createHash("sha256").update(text).digest("base64"),
          },
        ],
      }),
    });
    const { artifactId, uploadId, uploads } = decodeStarted(created.body);
    const statuses = await Promise.all(
      uploads.map(async (upload) => {
        const { status } = await fetch(upload.url, {
          method: "PUT",
          headers: upload.headers,
          body: text,
        });

        return status;
      }),
    );
    expect(statuses).toStrictEqual([200]);
    await expect(
      sendApp("POST", `/api/uploads/${uploadId}/commit`, { headers }),
    ).resolves.toMatchObject({ status: 200 });

    const shell = await sendApp("GET", `/a/${artifactId}`, { headers: { Cookie } });
    const { host, ticket } = frameIn(shell.body);
    const opened = await sendContent(ticket, {}, host);
    const page = String(opened.headers.location).replace(/^\/live/u, "");
    const view = { Cookie: pairIn(opened.cookies, "__Secure-view") };
    const shown = await sendContent(page, view, host);
    const refused = await sendContent(page, {}, host);
    const elsewhere = await sendContent(page, view, `${"0".repeat(32)}.view.example`);

    expect(host).toMatch(hosts);
    expect(opened.statusCode).toBe(302);
    expect(shown.statusCode).toBe(200);
    expect(shown.body).toContain("Héllo</h1>");
    expect(refused.statusCode).toBe(403);
    expect(elsewhere.statusCode).toBe(404);
  });

  test("requires sign-in and serves the diagram library", async () => {
    await expect(sendApp("GET", "/api/me")).resolves.toMatchObject({ status: 401 });
    await expect(sendContent("/assets/mermaid-13.0.0.min.js")).resolves.toMatchObject({
      statusCode: 200,
      body: "mermaid",
    });
  });

  test("checks workflow tokens", async () => {
    const sent = {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: "nonsense" }),
    };

    await expect(sendApp("POST", "/api/workflow-token", sent)).resolves.toMatchObject({
      status: 400,
      body: expect.stringContaining("could not be verified") as unknown,
    });
  });

  test("cleans up on a schedule", async () => {
    await expect(cleanup.handler()).resolves.toStrictEqual({ expired: 0, deleted: 0, uploads: 0 });
  });

  test.each([
    [
      "a workflow on any branch",
      { workflows: [{ ...WORKFLOW, workflow: "acme/docs/.github/workflows/a.yml@refs/heads/*" }] },
    ],
    [
      "a workflow that pull requests can start",
      { workflows: [{ ...WORKFLOW, events: ["pull_request"] }] },
    ],
    ["an address without HTTPS", { appOrigin: "http://artifacts.acme.example" }],
    ["a content address without its stage", { contentUrl: `https://${CONTENT_HOST}` }],
    ["a wildcard over a whole top-level domain", { contentUrl: "https://*.example" }],
    ["no storage limit", { storageLimit: 0 }],
  ])("refuses to start with %s", (_name, change) => {
    writeFileSync(join(root, "settings.json"), JSON.stringify({ ...SETTINGS, ...change }));

    expect(() => openServices()).toThrow(`["${Object.keys(change).join("")}"]`);
  });
});
