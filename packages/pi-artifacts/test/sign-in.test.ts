import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { openAccounts } from "../server/accounts.ts";
import { createApp } from "../server/app.ts";
import { openBlobs } from "../server/blobs.ts";
import { openProvider } from "../server/provider.ts";
import type { Directory } from "../server/provider.ts";
import { openStore } from "../server/store.ts";
import { openTable } from "../server/table.ts";
import { openWorkflows } from "../server/workflows.ts";
import { CLIENT_ID, CLIENT_SECRET, startProvider } from "./fake-provider.ts";
import { startDatabase, startStorage } from "./local-aws.ts";

const ORIGIN = "https://artifacts.acme.example";
const TENANT = "11111111-2222-3333-4444-555555555555";
const ENTRA: Directory = { kind: "entra", tenant: TENANT };
const GOOGLE: Directory = {
  kind: "google",
  domain: "acme.example",
  admins: ["ada@acme.example"],
  members: ["mo@acme.example"],
};
const ENTRA_ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const SETUP_TIMEOUT_MS = 30_000;

const decodeToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));
const decodeStarted = Schema.decodeUnknownSync(
  Schema.Struct({
    artifactId: Schema.String,
    uploadId: Schema.String,
    uploads: Schema.Array(
      Schema.Struct({ url: Schema.String, headers: Schema.Record(Schema.String, Schema.String) }),
    ),
  }),
);

type App = ReturnType<typeof createApp>;
type Browser = ReturnType<typeof openBrowser>;
type Provider = Awaited<ReturnType<typeof startProvider>>;

let database: Awaited<ReturnType<typeof startDatabase>>;
let storage: Awaited<ReturnType<typeof startStorage>>;
let time = 0;
let events: Array<string> = [];

function now(): number {
  return time;
}

async function openApp(directory = ENTRA, issuer = ENTRA_ISSUER) {
  const provider = await startProvider(issuer);
  const table = openTable(database.client, "sign-in");
  const app = createApp({
    origin: ORIGIN,
    contentUrl: "https://content.example/live",
    accounts: openAccounts({ table, now }),
    store: openStore({
      table,
      blobs: openBlobs(storage.client, storage.bucket),
      now,
      storageLimit: 1_000_000,
    }),
    workflows: openWorkflows({ audience: ORIGIN, workflows: [] }),
    provider: openProvider({
      directory,
      clientId: CLIENT_ID,
      readClientSecret: async () => CLIENT_SECRET,
      callback: `${ORIGIN}/auth/callback`,
      fetch: provider.fetch,
    }),
    report: (event) => {
      events.push(event);
    },
  });

  return { app, provider };
}

function openBrowser(app: App) {
  const jar = new Map<string, string>();

  const send = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("cookie", [...jar].map(([name, value]) => `${name}=${value}`).join("; "));
    const response = await app.request(new Request(new URL(path, ORIGIN), { ...init, headers }));

    for (const cookie of response.headers.getSetCookie()) {
      const { name = "", value = "" } =
        /^(?<name>[^=]+)=(?<value>[^;]*)/u.exec(cookie)?.groups ?? {};

      if (value === "") {
        jar.delete(name);
      } else {
        jar.set(name, value);
      }
    }

    return response;
  };

  return {
    jar,
    get: async (path: string) => send(path),
    post: async (path: string, fields: Readonly<Record<string, string>>, origin = ORIGIN) =>
      send(path, { method: "POST", headers: { origin }, body: new URLSearchParams(fields) }),
    json: async (method: string, path: string, body: object) =>
      send(path, {
        method,
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
  };
}

function employee(roles: ReadonlyArray<string> = ["Member"], oid = randomUUID()) {
  return { tid: TENANT, oid, name: "Sam <b>", roles: [...roles], acct: 0 };
}

function locationOf(response: Response): string {
  return response.headers.get("location") ?? "";
}

function cookieIn(browser: Browser, name: string): string {
  return browser.jar.get(name) ?? "";
}

function codeIn(response: Response): string {
  return new URL(locationOf(response)).searchParams.get("code") ?? "";
}

async function signIn(
  browser: Browser,
  provider: Provider,
  claims: Parameters<Provider["approve"]>[1],
  to = "/api/me",
): Promise<Response> {
  const started = await browser.get(`/sign-in?to=${encodeURIComponent(to)}`);

  return browser.get(provider.approve(locationOf(started), claims));
}

function startPi() {
  const verifier = randomBytes(32).toString("base64url");

  return {
    verifier,
    request: {
      challenge: createHash("sha256").update(verifier).digest("base64url"),
      port: "49152",
      state: randomBytes(32).toString("base64url"),
    },
  };
}

function asPi(app: App, token: string) {
  return async (method: string, path: string, body?: object): Promise<Response> =>
    app.request(
      new Request(new URL(path, ORIGIN), {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? null : { body: JSON.stringify(body) }),
      }),
    );
}

async function redeem(app: App, code: string, verifier: string): Promise<Response> {
  return app.request(
    new Request(`${ORIGIN}/api/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    }),
  );
}

async function connectPi(app: App, browser: Browser) {
  const { request, verifier } = startPi();
  const granted = await browser.post("/connect", request);
  const code = codeIn(granted);
  const response = await redeem(app, code, verifier);
  const { token } = decodeToken(await response.json());

  return { token, send: asPi(app, token) };
}

async function statusOf(response: Promise<Response>): Promise<number> {
  const { status } = await response;

  return status;
}

describe("signing in", () => {
  beforeAll(async () => {
    [database, storage] = await Promise.all([startDatabase(), startStorage()]);
    await database.createTable("sign-in");
  }, SETUP_TIMEOUT_MS);

  beforeEach(() => {
    time = Date.now();
    events = [];
  });

  afterAll(async () => {
    await Promise.all([database.stop(), storage.stop()]);
  });

  test("signs in someone with an app role and returns them to their page", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const claims = employee();
    const response = await signIn(browser, provider, claims);
    const cookie = response.headers.getSetCookie().find((value) => value.includes("session"));

    expect(locationOf(response)).toBe("/api/me");
    expect(cookie).toMatch(/^__Host-session=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax$/u);
    expect([...browser.jar.keys()]).toStrictEqual(["__Host-session"]);
    const me = await browser.get("/api/me");
    await expect(me.json()).resolves.toStrictEqual({
      id: `entra:${TENANT}:${claims.oid}`,
      name: "Sam <b>",
      role: "member",
    });
    expect(me.headers.get("cache-control")).toBe("no-store");
  });

  test.each([
    ["no app role", { roles: [] }],
    ["an unknown role", { roles: ["Reader"] }],
    ["a guest account", { acct: 1 }],
    ["no account type", { acct: undefined }],
    ["another tenant", { tid: randomUUID() }],
  ])("refuses %s", async (_name, change) => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const response = await signIn(browser, provider, { ...employee(), ...change });

    expect(response.status).toBe(403);
    expect(browser.jar.size).toBe(0);
    expect(events).toStrictEqual(["sign-in refused"]);
  });

  test("accepts only approved, verified accounts from the Google domain", async () => {
    const { app, provider } = await openApp(GOOGLE, "https://accounts.google.com");
    const mo = { sub: "g-1", hd: "acme.example", email: "Mo@acme.example", email_verified: true };
    const attempt = async (change: object) =>
      statusOf(signIn(openBrowser(app), provider, { ...mo, ...change }));

    await expect(attempt({})).resolves.toBe(302);
    await expect(attempt({ hd: undefined })).resolves.toBe(403);
    await expect(attempt({ hd: "sub.acme.example" })).resolves.toBe(403);
    await expect(attempt({ email_verified: false })).resolves.toBe(403);
    await expect(attempt({ email: "eve@acme.example" })).resolves.toBe(403);
  });

  test("finishes a sign-in only once and only in the browser that started it", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const started = await browser.get("/sign-in");
    const callback = provider.approve(locationOf(started), employee());
    const cookie = cookieIn(browser, "__Host-signin");

    await expect(statusOf(openBrowser(app).get(callback))).resolves.toBe(400);
    await expect(statusOf(browser.get(callback))).resolves.toBe(302);
    browser.jar.set("__Host-signin", cookie);
    await expect(statusOf(browser.get(callback))).resolves.toBe(400);
  });

  test("refuses a wrong state, a wrong signature and a late callback", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const first = await browser.get("/sign-in");
    const altered = new URL(provider.approve(locationOf(first), employee()));
    altered.searchParams.set("state", "other");
    await expect(statusOf(browser.get(altered.href))).resolves.toBe(400);

    const second = await browser.get("/sign-in");
    const late = provider.approve(locationOf(second), employee());
    time += 10 * MINUTE_MS;
    await expect(statusOf(browser.get(late))).resolves.toBe(400);

    provider.signWithWrongKey();
    await expect(statusOf(signIn(browser, provider, employee()))).resolves.toBe(400);
    expect(browser.jar.size).toBe(0);
  });

  test.each([
    "https://evil.example",
    "//evil.example",
    String.raw`/\evil.example`,
    "/\t/evil.example",
  ])("never returns to %j after signing in", async (to) => {
    const { app, provider } = await openApp();

    expect(locationOf(await signIn(openBrowser(app), provider, employee(), to))).toBe("/");
  });

  test("ends a browser session after an idle hour, 8 hours or signing out", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const me = async () => statusOf(browser.get("/api/me"));
    await signIn(browser, provider, employee());
    time += HOUR_MS;
    await expect(me()).resolves.toBe(401);

    await signIn(browser, provider, employee());

    for (let minutes = 50; minutes < 480; minutes += 50) {
      time += 50 * MINUTE_MS;
      await expect(me()).resolves.toBe(200);
    }

    time += 30 * MINUTE_MS;
    await expect(me()).resolves.toBe(401);

    await signIn(browser, provider, employee());
    const cookie = cookieIn(browser, "__Host-session");
    await browser.post("/sign-out", {});
    browser.jar.set("__Host-session", cookie);
    await expect(me()).resolves.toBe(401);
  });

  test("connects Pi only after a click by someone signed in", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    const { request, verifier } = startPi();
    const path = `/connect?${new URLSearchParams(request).toString()}`;
    const anonymous = await browser.get(path);
    expect(locationOf(anonymous)).toBe(`/sign-in?to=${encodeURIComponent(path)}`);
    await expect(statusOf(browser.post("/connect", request))).resolves.toBe(400);

    expect(locationOf(await signIn(browser, provider, employee(), path))).toBe(path);
    const page = await browser.get(path);
    await expect(page.text()).resolves.toContain("as Sam &lt;b&gt; for 8 hours");
    expect(page.headers.get("content-security-policy")).toContain(
      "form-action 'self' http://127.0.0.1:49152",
    );

    const granted = await browser.post("/connect", request);
    const target = new URL(locationOf(granted));
    const code = codeIn(granted);
    expect(target.origin + target.pathname).toBe("http://127.0.0.1:49152/callback");
    expect(target.searchParams.get("state")).toBe(request.state);

    const redeemed = await redeem(app, code, verifier);
    const { token } = decodeToken(await redeemed.json());
    const send = asPi(app, token);
    await expect(statusOf(redeem(app, code, verifier))).resolves.toBe(400);
    time += 7 * HOUR_MS;
    await expect(statusOf(send("GET", "/api/me"))).resolves.toBe(200);
    time += HOUR_MS;
    await expect(statusOf(send("GET", "/api/me"))).resolves.toBe(401);
  });

  test("refuses a Pi code with another verifier or after a minute", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    await signIn(browser, provider, employee());
    const { request, verifier } = startPi();
    const issue = async () => {
      const granted = await browser.post("/connect", request);

      return codeIn(granted);
    };
    const stolen = await issue();
    await expect(statusOf(redeem(app, stolen, startPi().verifier))).resolves.toBe(400);
    await expect(statusOf(redeem(app, stolen, verifier))).resolves.toBe(400);

    const late = await issue();
    time += MINUTE_MS;
    await expect(statusOf(redeem(app, late, verifier))).resolves.toBe(400);
    await expect(statusOf(browser.post("/connect", { ...request, port: "80" }))).resolves.toBe(400);
  });

  test("keeps browser and Pi credentials apart, and refuses other sites and hosts", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    await signIn(browser, provider, employee());
    const cookie = cookieIn(browser, "__Host-session");
    const { token } = await connectPi(app, browser);
    const swapped = openBrowser(app);
    swapped.jar.set("__Host-session", token);

    await expect(statusOf(asPi(app, cookie)("GET", "/api/me"))).resolves.toBe(401);
    await expect(statusOf(swapped.get("/api/me"))).resolves.toBe(401);
    await expect(
      statusOf(browser.post("/connect", startPi().request, "https://other.acme.example")),
    ).resolves.toBe(403);
    await expect(
      statusOf(browser.post("/sign-out", {}, "https://other.acme.example")),
    ).resolves.toBe(403);
    await expect(statusOf(browser.get("https://other.example/api/me"))).resolves.toBe(404);
  });

  test("removes someone at once, and restoring them does not revive old sessions", async () => {
    const { app, provider } = await openApp();
    const claims = employee();
    const id = `entra:${TENANT}:${claims.oid}`;
    const path = `/api/people/${encodeURIComponent(id)}`;
    const [browser, admin] = [openBrowser(app), openBrowser(app)];
    await signIn(browser, provider, claims);
    await signIn(admin, provider, employee(["Admin"]));
    const pi = await connectPi(app, browser);
    const both = async () =>
      Promise.all([statusOf(browser.get("/api/me")), statusOf(pi.send("GET", "/api/me"))]);
    await expect(both()).resolves.toStrictEqual([200, 200]);
    await expect(statusOf(browser.json("PUT", path, { access: "active" }))).resolves.toBe(403);
    await expect(statusOf(browser.get("/api/people"))).resolves.toBe(403);
    await vi.waitFor(async () => {
      const people = await admin.get("/api/people");
      await expect(people.text()).resolves.toContain(id);
    });

    time += 1;
    await expect(statusOf(admin.json("PUT", path, { access: "removed" }))).resolves.toBe(200);
    await expect(both()).resolves.toStrictEqual([401, 401]);
    await expect(statusOf(signIn(browser, provider, claims))).resolves.toBe(403);

    time += 1;
    await admin.json("PUT", path, { access: "active" });
    await expect(statusOf(pi.send("GET", "/api/me"))).resolves.toBe(401);
    time += 1;
    await expect(statusOf(signIn(browser, provider, claims))).resolves.toBe(302);
    await expect(both()).resolves.toStrictEqual([200, 401]);
  });

  test("stops an admin removing themselves or someone unknown", async () => {
    const { app, provider } = await openApp();
    const admin = openBrowser(app);
    const claims = employee(["Admin"]);
    await signIn(admin, provider, claims);
    const remove = async (id: string) =>
      statusOf(admin.json("PUT", `/api/people/${encodeURIComponent(id)}`, { access: "removed" }));

    await expect(remove(`entra:${TENANT}:${claims.oid}`)).resolves.toBe(403);
    await expect(remove("entra:nobody")).resolves.toBe(404);
  });

  test("explains a request that is too large or not valid", async () => {
    const { app, provider } = await openApp();
    const browser = openBrowser(app);
    await signIn(browser, provider, employee());
    const { send } = await connectPi(app, browser);
    const large = { notes: "x".repeat(600 * 1024) };

    await expect(statusOf(send("POST", "/api/uploads", large))).resolves.toBe(413);
    await expect(statusOf(send("POST", "/api/uploads"))).resolves.toBe(400);
    await expect(statusOf(browser.get("/api/artifacts?cursor=x"))).resolves.toBe(400);
    expect(events).toStrictEqual([]);
  });

  test("publishes, changes and deletes through the API", async () => {
    const { app, provider } = await openApp();
    const [mine, theirs] = [openBrowser(app), openBrowser(app)];
    await signIn(mine, provider, employee());
    await signIn(theirs, provider, employee());
    const { send } = await connectPi(app, mine);
    const text = "# Plan";
    const started = await send("POST", "/api/uploads", {
      target: { title: "Plan", visibility: "private", lifetimeDays: 30 },
      entry: "index.md",
      notes: "",
      files: [
        {
          path: "index.md",
          type: "text/markdown",
          bytes: text.length,
          sha256: createHash("sha256").update(text).digest("base64"),
        },
      ],
    });
    const { artifactId, uploadId, uploads } = decodeStarted(await started.json());
    await Promise.all(
      uploads.map(async ({ headers, url }) => fetch(url, { method: "PUT", headers, body: text })),
    );
    const committed = await send("POST", `/api/uploads/${uploadId}/commit`);
    const path = `/api/artifacts/${artifactId}`;

    await expect(committed.json()).resolves.toStrictEqual({ artifactId, version: 1 });
    await expect(statusOf(theirs.get(path))).resolves.toBe(404);
    const changed = await send("PATCH", path, { title: "Budget" });
    await expect(changed.json()).resolves.toMatchObject({ title: "Budget", version: 1 });
    const versions = await mine.get(`${path}/versions`);
    await expect(versions.json()).resolves.toMatchObject({ versions: [{ number: 1 }] });
    await vi.waitFor(async () => {
      const listed = await mine.get("/api/artifacts?search=budget");
      await expect(listed.json()).resolves.toMatchObject({ artifacts: [{ id: artifactId }] });
    });
    await expect(statusOf(send("PATCH", path, { visibility: "public" }))).resolves.toBe(400);
    await expect(statusOf(send("DELETE", path))).resolves.toBe(200);
    await expect(statusOf(mine.get(path))).resolves.toBe(404);
  });
});
