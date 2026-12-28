import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { openAccounts } from "../server/accounts.ts";
import { createApp } from "../server/app.ts";
import { openBlobs } from "../server/blobs.ts";
import { createContent } from "../server/content.ts";
import { DAY_MS, decodeChanges, decodePublishRequest } from "../server/model.ts";
import type { Principal } from "../server/model.ts";
import { openProvider } from "../server/provider.ts";
import { openStore } from "../server/store.ts";
import { openTable } from "../server/table.ts";
import { openWorkflows } from "../server/workflows.ts";
import { startDatabase, startStorage } from "./local-aws.ts";

const ORIGIN = "https://artifacts.acme.example";
const HOST = "https://abc.execute-api.example";
const CONTENT = `${HOST}/live`;
const MINUTE_MS = 60_000;
const SETUP_TIMEOUT_MS = 30_000;
const ana = { id: "ana", name: "Ana <i>", role: "member" } as const;
const ben = { id: "ben", name: "Ben", role: "member" } as const;
const ada = { id: "ada", name: "Ada", role: "admin" } as const;

type Files = Readonly<Record<string, string>>;
type Services = ReturnType<typeof openServices>;

let database: Awaited<ReturnType<typeof startDatabase>>;
let storage: Awaited<ReturnType<typeof startStorage>>;
let services: Services;
let time = 0;

function now(): number {
  return time;
}

function openServices(contentUrl = CONTENT) {
  const table = openTable(database.client, "viewer");
  const blobs = openBlobs(storage.client, storage.bucket);
  const accounts = openAccounts({ table, now });
  const store = openStore({ table, blobs, now, storageLimit: 1_000_000 });
  const events: Array<string> = [];
  const report = (event: string): void => {
    events.push(event);
  };

  return {
    accounts,
    store,
    events,
    app: createApp({
      origin: ORIGIN,
      contentUrl,
      accounts,
      store,
      report,
      workflows: openWorkflows({ audience: ORIGIN, workflows: [] }),
      provider: openProvider({
        directory: { kind: "entra", tenant: "unused" },
        clientId: "unused",
        readClientSecret: async () => "unused",
        callback: `${ORIGIN}/auth/callback`,
        fetch: async () => Response.error(),
      }),
    }),
    content: createContent({
      url: contentUrl,
      appOrigin: ORIGIN,
      accounts,
      store,
      blobs,
      report,
      readAsset: async (name) => new TextEncoder().encode(name),
    }),
  };
}

async function send(target: object, files: Files, entry: string, types: Files = {}, notes = "") {
  const { store } = services;
  const request = decodePublishRequest({
    target,
    entry,
    notes,
    files: Object.entries(files).map(([path, text]) => ({
      path,
      type: types[path] ?? "application/octet-stream",
      bytes: Buffer.byteLength(text),
      sha256: createHash("sha256").update(text).digest("base64"),
    })),
  });
  const { artifactId, uploadId, uploads } = await store.start(ana, request);
  await Promise.all(
    uploads.map(async ({ headers, path, url }) =>
      fetch(url, { method: "PUT", headers, body: files[path] ?? "" }),
    ),
  );
  await store.commit(ana, uploadId);

  return artifactId;
}

async function publish(files: Files, entry: string, visibility = "private", types: Files = {}) {
  return send({ title: "Plan <b>", visibility, lifetimeDays: 30 }, files, entry, types);
}

async function signIn(person: Principal & { readonly name: string }): Promise<string> {
  await services.accounts.admit(person);

  return services.accounts.openSession(person.id, "browser");
}

async function openShell(session: string, path: string): Promise<Response> {
  return services.app.request(
    new Request(`${ORIGIN}/a/${path}`, { headers: { cookie: `__Host-session=${session}` } }),
  );
}

async function openTicket(session: string, path: string): Promise<string> {
  const shell = await openShell(session, path);

  return (
    /src="https:\/\/abc\.execute-api\.example\/live(?<path>\/t\/[\w-]{43})"/u.exec(
      await shell.text(),
    )?.groups?.path ?? ""
  );
}

async function getContent(path: string, headers: Files = {}): Promise<Response> {
  return services.content.request(new Request(`${HOST}${path}`, { headers }));
}

function locationOf(response: Response): string {
  return response.headers.get("location") ?? "";
}

function cookieOf(response: Response): string {
  const [pair = ""] = (response.headers.get("set-cookie") ?? "").split(";");

  return pair;
}

async function openOwnAddress(session: string, text: string) {
  const id = await publish({ "index.html": text }, "index.html");
  const shell = await openShell(session, id);
  const page = await shell.text();
  const { host = "", path = "" } =
    /src="(?<host>https:\/\/[\da-f]{32}\.view\.example)(?<path>\/t\/[\w-]{43})"/u.exec(page)
      ?.groups ?? {};

  return { host, path, policy: policyOf(shell) };
}

async function openView(session: string, path: string) {
  const opened = await getContent(await openTicket(session, path));
  const location = opened.headers.get("location") ?? "";
  const folder = /^\/live(?<folder>\/v\/[\w-]{43}\/)/u.exec(location)?.groups?.folder ?? "";
  const cookie = opened.headers.get("set-cookie") ?? "";
  const [pair = ""] = cookie.split(";");

  return {
    opened,
    cookie,
    folder,
    entry: location.slice(`/live${folder}`.length),
    get: async (file: string, headers: Files = {}) =>
      getContent(`${folder}${file}`, { cookie: pair, ...headers }),
  };
}

function policyOf(response: Response): string {
  return response.headers.get("content-security-policy") ?? "";
}

function nonceIn(policy: string): string {
  return /script-src 'nonce-(?<nonce>[^']+)'/u.exec(policy)?.groups?.nonce ?? "none";
}

async function statusOf(response: Promise<Response>): Promise<number> {
  const { status } = await response;

  return status;
}

describe("viewing an artifact", () => {
  beforeAll(async () => {
    [database, storage] = await Promise.all([startDatabase(), startStorage()]);
    await database.createTable("viewer");
  }, SETUP_TIMEOUT_MS);

  beforeEach(() => {
    time = Date.UTC(2027, 0, 1);
    services = openServices();
  });

  afterAll(async () => {
    await Promise.all([database.stop(), storage.stop()]);
  });

  test("shows who published it around a frame on the other host", async () => {
    const id = await publish({ "index.html": "x" }, "index.html");
    const shell = await openShell(await signIn(ana), id);
    const page = await shell.text();
    const policy = policyOf(shell);
    const nonce = nonceIn(policy);

    expect(page).toContain("<strong>Plan &lt;b&gt;</strong>");
    expect(page).toMatch(/Published by Ana &lt;i&gt; on\s+2027-01-01/u);
    expect(page).toContain('sandbox="allow-scripts allow-same-origin allow-downloads"');
    expect(page).toContain(`<script nonce="${nonce}">`);
    expect(policy).toContain(`frame-src ${HOST};`);
    expect(policy).toContain("require-trusted-types-for 'script'");
  });

  test("offers every file and version, and says who can see it and until when", async () => {
    const id = await publish({ "index.md": "# One", "b c.txt": "b" }, "index.md", "organization");
    const target = { artifactId: id, remove: [], replaceAll: false };
    await send(target, { "index.md": "# Two" }, "index.md", {}, "Second <try>");
    const session = await signIn(ben);
    const [latest, first] = await Promise.all([
      openShell(session, id).then(async (response) => response.text()),
      openShell(session, `${id}?version=1`).then(async (response) => response.text()),
    ]);

    expect(latest).toContain("<summary>Files (2)</summary>");
    expect(latest).toContain(`href="/a/${id}?file=b+c.txt"`);
    expect(latest).toContain("<summary>Version 2 (latest)</summary>");
    expect(latest).toContain(`href="/a/${id}?version=1"`);
    expect(latest).toContain("Ana &lt;i&gt;, 2027-01-01: Second &lt;try&gt;");
    expect(latest).toContain("Everyone in the company · Expires 2027-01-31");
    expect(latest).toContain(`data-copy="${ORIGIN}/a/${id}"`);
    expect(latest).toContain("Only Ana &lt;i&gt; can change who sees it.");
    expect(first).toContain("<summary>Version 1</summary>");
    expect(first).toContain(`href="/a/${id}?version=1&amp;file=b+c.txt"`);
    expect(first).toContain(`data-copy="${ORIGIN}/a/${id}?version=1"`);
  });

  test("opens the file that a link names, and hides a session's generated page", async () => {
    const files = { "index.md": "# Hi", "s.jsonl": "{}", "s.jsonl.html": "session page" };
    const id = await publish(files, "index.md");
    const session = await signIn(ana);
    const shell = await openShell(session, id);
    const view = await openView(session, `${id}?file=s.jsonl`);
    const page = await view.get(view.entry);

    await expect(shell.text()).resolves.not.toContain("s.jsonl.html");
    await expect(page.text()).resolves.toBe("session page");
    await expect(statusOf(openShell(session, `${id}?file=none.txt`))).resolves.toBe(404);
  });

  test("can give each artifact its own web address", async () => {
    services = openServices("https://*.view.example");
    const session = await signIn(ana);
    const request = async (url: string, headers: Files = {}) =>
      services.content.request(new Request(url, { headers }));
    const [one, two, spare] = await Promise.all([
      openOwnAddress(session, "one"),
      openOwnAddress(session, "two"),
      openOwnAddress(session, "spare"),
    ]);
    const opened = await request(`${one.host}${one.path}`);
    const location = locationOf(opened);
    const cookie = cookieOf(opened);
    const page = await request(`${one.host}${location}`, { cookie });

    expect(one.host).not.toBe(two.host);
    expect(one.policy).toContain("frame-src https://*.view.example;");
    expect(opened.headers.get("clear-site-data")).toBeNull();
    expect(page.headers.get("origin-agent-cluster")).toBe("?1");
    await expect(page.text()).resolves.toBe("one");
    await expect(statusOf(request(`${two.host}${location}`, { cookie }))).resolves.toBe(404);
    await expect(statusOf(request(`${two.host}${spare.path}`))).resolves.toBe(404);
    await expect(statusOf(request(`https://view.example${location}`))).resolves.toBe(404);
    await expect(statusOf(request(`https://x.view.example${location}`))).resolves.toBe(404);
  });

  test("asks for sign-in first and hides what someone may not see", async () => {
    const id = await publish({ "index.html": "x" }, "index.html");
    const anonymous = await openShell("none", `${id}?version=1`);

    expect(anonymous.headers.get("location")).toBe(
      `/sign-in?to=${encodeURIComponent(`/a/${id}?version=1`)}`,
    );
    await expect(statusOf(openShell(await signIn(ben), id))).resolves.toBe(404);
    const session = await signIn(ana);
    await expect(statusOf(openShell(session, `${id}?version=2`))).resolves.toBe(404);
    await expect(statusOf(openShell(session, `${id}?version=x`))).resolves.toBe(404);
  });

  test("opens a ticket once and binds the view to its cookie", async () => {
    const id = await publish({ "index.html": "<p>hi", "a b/é.txt": "deep" }, "index.html");
    const session = await signIn(ana);
    const ticket = await openTicket(session, id);
    await expect(statusOf(getContent(ticket))).resolves.toBe(302);
    await expect(statusOf(getContent(ticket))).resolves.toBe(410);

    const view = await openView(session, id);
    const other = await openView(session, id);
    expect(view.cookie).toMatch(
      /^__Secure-view=[\w-]{43}; Path=\/live\/v\/[\w-]{43}\/; HttpOnly; Secure; SameSite=None; Partitioned$/u,
    );
    const page = await view.get(view.entry);
    await expect(page.text()).resolves.toBe("<p>hi");
    const deep = await view.get("a%20b/%C3%A9.txt");
    await expect(deep.text()).resolves.toBe("deep");
    await expect(statusOf(getContent(`${view.folder}index.html`))).resolves.toBe(403);
    await expect(
      statusOf(view.get("index.html", { cookie: other.cookie.split(";", 1).join("") })),
    ).resolves.toBe(403);
  });

  test("refuses a ticket after a minute", async () => {
    const id = await publish({ "index.html": "x" }, "index.html");
    const ticket = await openTicket(await signIn(ana), id);
    time += MINUTE_MS;

    await expect(statusOf(getContent(ticket))).resolves.toBe(410);
  });

  test.each([
    [
      "the viewer signs out",
      403,
      async (_id: string, session: string) => services.accounts.closeSession(session),
    ],
    [
      "an admin removes the viewer",
      403,
      async () => services.accounts.setAccess(ada, ben.id, "removed"),
    ],
    [
      "the owner makes it private",
      404,
      async (id: string) => {
        await services.store.change(ana, id, { visibility: "private" });
      },
    ],
    ["the owner deletes it", 404, async (id: string) => services.store.remove(ana, id)],
  ])("stops serving files when %s", async (_name, status, act) => {
    await services.accounts.setAccess(ada, ben.id, "active").catch(() => undefined);
    time += 1;
    const id = await publish({ "index.html": "x" }, "index.html", "organization");
    const session = await signIn(ben);
    const view = await openView(session, id);
    await expect(statusOf(view.get("index.html"))).resolves.toBe(200);
    await act(id, session);

    await expect(statusOf(view.get("index.html"))).resolves.toBe(status);
  });

  test("stops serving files when the artifact expires", async () => {
    const id = await publish({ "index.html": "x" }, "index.html");
    await services.store.change(ana, id, { lifetimeDays: 1 });
    time += DAY_MS - MINUTE_MS;
    const view = await openView(await signIn(ana), id);
    await expect(statusOf(view.get("index.html"))).resolves.toBe(200);
    time += MINUTE_MS;

    await expect(statusOf(view.get("index.html"))).resolves.toBe(404);
  });

  test("renders Markdown from the original, with its own Mermaid", async () => {
    const id = await publish(
      { "index.md": "# Hi\n\n[data](d.csv)\n\n```mermaid\nflowchart TD\n```\n", "d.csv": "a\n1\n" },
      "index.md",
    );
    const view = await openView(await signIn(ana), id);
    const page = await view.get(view.entry);
    const folder = await view.get("");
    const text = await page.text();

    expect(view.entry).toBe("index.md.html");
    expect(text).toContain('<a href="d.csv.html">data</a>');
    expect(text).toContain('<script src="/live/assets/mermaid-13.0.0.min.js">');
    await expect(folder.text()).resolves.toBe(text);
    const source = await view.get("index.md");
    expect(source.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const library = await getContent("/assets/mermaid-13.0.0.min.js");
    await expect(library.text()).resolves.toBe("mermaid-13.0.0.min.js");
  });

  test("points an index's links at the pages for a session and a drawing", async () => {
    const files = {
      "index.md": "[chat](chat.jsonl) [logo](logo.svg) [data](data.bin)",
      "chat.jsonl": "{}",
      "chat.jsonl.html": "session page",
      "logo.svg": "<svg/>",
      "data.bin": "x",
    };
    const id = await publish(files, "index.md");
    const view = await openView(await signIn(ana), id);
    const index = await view.get(view.entry);
    const text = await index.text();
    const chat = await view.get("chat.jsonl.html");
    const logo = await view.get("logo.svg.html");

    expect(text).toContain('href="chat.jsonl.html"');
    expect(text).toContain('href="logo.svg.html"');
    expect(text).toContain('href="data.bin"');
    await expect(chat.text()).resolves.toBe("session page");
    await expect(logo.text()).resolves.toContain('<img src="./logo.svg"');
  });

  test("plays recordings with its own player, and serves no other assets", async () => {
    const view = await openView(await signIn(ana), await publish({ "a.cast": "{}" }, "a.cast"));
    const page = await view.get(view.entry);
    const style = await getContent("/assets/asciinema-player-3.19.0.css");

    expect(view.entry).toBe("a.cast.html");
    await expect(page.text()).resolves.toContain('data-recording="./a.cast"');
    expect(style.headers.get("content-type")).toBe("text/css; charset=utf-8");
    await expect(statusOf(getContent("/assets/settings.json"))).resolves.toBe(404);
    await expect(statusOf(getContent("/assets/..%2Fsettings.json"))).resolves.toBe(404);
  });

  test("opens a folder at its first index file", async () => {
    const files = { "index.html": "home", "index.md": "# No", "data/index.csv": "name\nx\n" };
    const view = await openView(await signIn(ana), await publish(files, "index.html"));
    const [home, data] = await Promise.all([view.get(""), view.get("data/")]);

    await expect(home.text()).resolves.toBe("home");
    await expect(data.text()).resolves.toContain("<th>name</th>");
    await expect(statusOf(view.get("other/"))).resolves.toBe(404);
  });

  test.each([
    ["page.html", "text/html; charset=utf-8", null, "page.html"],
    ["app.js", "text/javascript; charset=utf-8", null, "app.js"],
    ["logo.png", "image/png", null, "logo.png"],
    ["logo.svg", "image/svg+xml", "attachment", "logo.svg.html"],
    ["report.pdf", "application/pdf", "attachment", "report.pdf.html"],
    ["feed.xml", "text/xml", "attachment", "feed.xml.html"],
    ["data.bin", "application/octet-stream", "attachment", "data.bin.html"],
  ])("serves %s as %s", async (path, type, disposition, entry) => {
    const id = await publish({ [path]: "x" }, path);
    const view = await openView(await signIn(ana), id);
    const { headers } = await view.get(path);

    expect(view.entry).toBe(entry);
    expect(headers.get("content-type")).toBe(type);
    expect(headers.get("content-disposition")).toBe(disposition);
    expect(headers.get("x-content-type-options")).toBe("nosniff");
    await expect(statusOf(view.get(entry))).resolves.toBe(200);
  });

  test("believes a publisher's type only when it says plain text", async () => {
    const files = { "a.ts": "let a;", "b.png": "<script>" };
    const types = { "a.ts": "text/plain; charset=utf-8", "b.png": "text/html" };
    const view = await openView(await signIn(ana), await publish(files, "a.ts", "private", types));
    const [text, image] = await Promise.all([view.get("a.ts"), view.get("b.png")]);

    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(image.headers.get("content-type")).toBe("image/png");
  });

  test("sends the part of a file that a player asks for", async () => {
    const view = await openView(
      await signIn(ana),
      await publish({ "a.mp4": "0123456789" }, "a.mp4"),
    );
    const part = await view.get("a.mp4", { range: "bytes=2-4" });

    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe("bytes 2-4/10");
    await expect(part.text()).resolves.toBe("234");
    await expect(statusOf(view.get("a.mp4", { range: "bytes=99-" }))).resolves.toBe(416);
  });

  test("blocks outside hosts until an admin allows one", async () => {
    const id = await publish({ "index.html": "x" }, "index.html");
    const session = await signIn(ana);
    const policy = async () => {
      const view = await openView(session, id);
      return policyOf(await view.get("index.html"));
    };
    const changes = decodeChanges({ allowedHosts: ["cdn.example.com"] });

    await expect(policy()).resolves.toMatch(/^default-src 'self'; script-src 'self' 'unsafe-/u);
    await expect(services.store.change(ana, id, changes)).rejects.toThrow("Only an admin");
    await services.store.change(ada, id, changes);
    await expect(policy()).resolves.toContain("script-src 'self' https://cdn.example.com ");
    await expect(policy()).resolves.toContain(`frame-ancestors ${ORIGIN}`);
  });

  test.each(["*.example.com", "https://a.example", "a.example;", "localhost", "a.example/x"])(
    "refuses %s as an allowed host",
    (host) => {
      expect(() => decodeChanges({ allowedHosts: [host] })).toThrow('["allowedHosts"][0]');
    },
  );

  test("reports missing storage without naming the file", async () => {
    const view = await openView(
      await signIn(ana),
      await publish({ "secret.txt": "x" }, "secret.txt"),
    );
    storage.objects.clear();

    await expect(statusOf(view.get("secret.txt"))).resolves.toBe(500);
    expect(services.events.join()).toMatch(/^content failed: \w+$/u);
  });
});
