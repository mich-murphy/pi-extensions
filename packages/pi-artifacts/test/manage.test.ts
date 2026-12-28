import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { connectPi } from "../connect.ts";
import { openService } from "../service.ts";
import type { Settings } from "../service.ts";
import { startService } from "./local-service.ts";

const SETUP_TIMEOUT_MS = 30_000;
const ana = { id: "ana", name: "Ana <i>", role: "member" } as const;
const ben = { id: "ben", name: "Ben", role: "member" } as const;
const ada = { id: "ada", name: "Ada", role: "admin" } as const;

type Browser = Awaited<ReturnType<Awaited<ReturnType<typeof startService>>["browseAs"]>>;

let service: Awaited<ReturnType<typeof startService>>;
let anaBrowser: Browser;
let benBrowser: Browser;
let adaBrowser: Browser;
let token = "";

async function publish(title: string, visibility: Settings["visibility"] = "private") {
  const client = openService(service.url, token);
  const files = [
    { path: "index.md", type: "text/markdown", bytes: new TextEncoder().encode("# Plan") },
  ];
  const { artifactId } = await client.publish({
    target: { title, visibility, lifetimeDays: 30 },
    entry: "index.md",
    notes: "First <draft>",
    files,
  });

  return { id: artifactId, path: `/manage/${artifactId}`, client, files };
}

async function read(browser: Browser, path: string): Promise<string> {
  const response = await browser.get(path);

  return response.text();
}

async function statusOf(response: Promise<Response>): Promise<number> {
  const { status } = await response;

  return status;
}

async function waitForText(browser: Browser, path: string, text: string): Promise<string> {
  return vi.waitFor(
    async () => {
      const page = await read(browser, path);
      expect(page).toContain(text);

      return page;
    },
    { timeout: 5000, interval: 50 },
  );
}

describe("managing artifacts in the browser", () => {
  beforeAll(async () => {
    service = await startService();
    [anaBrowser, benBrowser, adaBrowser] = await Promise.all([
      service.browseAs(ana),
      service.browseAs(ben),
      service.browseAs(ada),
    ]);
    token = await connectPi(service.url, await service.approveAs(ana));
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await service.stop();
  });

  test("lists and searches only what someone may see, as plain text", async () => {
    const secret = await publish("Secret <script>alert(1)</script>");
    const shared = await publish("Shared secret", "organization");
    const mine = await waitForText(anaBrowser, "/?search=SECRET", secret.id);
    const theirs = await waitForText(benBrowser, "/?search=SECRET", shared.id);

    expect(mine).toContain("Secret &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(mine).toContain("Ana &lt;i&gt;");
    expect(mine).not.toContain("<script");
    expect(theirs).not.toContain(secret.id);
    await expect(read(anaBrowser, "/?search=nothing")).resolves.toContain("No artifacts found.");
  });

  test("gives admins a separate view of everyone's private artifacts", async () => {
    const { id } = await publish("Quiet");
    const page = await waitForText(adaBrowser, "/?scope=private&search=quiet", id);

    expect(page).toContain(`value="private" selected`);
    await expect(read(adaBrowser, "/?search=quiet")).resolves.not.toContain(id);
    await expect(read(anaBrowser, "/?scope=mine&search=quiet")).resolves.toContain(id);
    await expect(read(anaBrowser, "/")).resolves.not.toContain(`value="private"`);
    await expect(statusOf(anaBrowser.get("/?scope=private"))).resolves.toBe(403);
    await expect(statusOf(anaBrowser.get("/?scope=other"))).resolves.toBe(400);
  });

  test("sends someone who isn't signed in to sign in, and refuses Pi's token", async () => {
    const { path } = await publish("Closed");

    for (const page of ["/", path, "/people"]) {
      const anonymous = await fetch(`${service.url}${page}`, { redirect: "manual" });
      expect(anonymous.headers.get("location")).toBe(`/sign-in?to=${encodeURIComponent(page)}`);
    }

    const asPi = await fetch(`${service.url}${path}/delete`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      redirect: "manual",
    });
    expect(asPi.headers.get("location")).toContain("/sign-in");
    await expect(statusOf(anaBrowser.get(path))).resolves.toBe(200);
  });

  test("shows every version with its publisher and notes", async () => {
    const { client, files, id, path } = await publish("History");
    await client.publish({
      target: { artifactId: id, remove: [], replaceAll: true },
      entry: "index.md",
      notes: "Second",
      files,
    });
    const page = await read(anaBrowser, path);

    expect(page).toContain(`href="/a/${id}?version=2"`);
    expect(page).toContain(`href="/a/${id}?version=1"`);
    expect(page).toContain("First &lt;draft&gt;");
    expect(page).toContain("Second");
  });

  test("lets the owner change and delete an artifact", async () => {
    const { client, id, path } = await publish("Before");

    for (const fields of [
      { title: "After" },
      { lifetimeDays: "365" },
      { visibility: "organization" },
    ]) {
      const response = await anaBrowser.post(path, fields);
      expect([response.status, response.headers.get("location")]).toStrictEqual([303, path]);
    }

    const shared = await anaBrowser.post(path, { visibility: "organization", from: "viewer" });
    expect(shared.headers.get("location")).toBe(`/a/${id}`);
    await expect(client.read(id)).resolves.toMatchObject({
      title: "After",
      lifetimeDays: 365,
      visibility: "organization",
    });

    for (const fields of [{ title: " " }, { lifetimeDays: "366" }, { visibility: "public" }, {}]) {
      await expect(statusOf(anaBrowser.post(path, fields))).resolves.toBe(400);
    }

    await expect(statusOf(anaBrowser.post(`${path}/delete`, {}))).resolves.toBe(303);
    await expect(statusOf(anaBrowser.get(path))).resolves.toBe(404);
  });

  test("lets a colleague look but not change anything", async () => {
    const { id, path } = await publish("Look", "organization");
    const page = await read(benBrowser, path);

    expect(page).toContain(`href="/a/${id}"`);
    expect(page).not.toContain(`action="${path}`);
    await expect(statusOf(benBrowser.post(path, { title: "x" }))).resolves.toBe(403);
    await expect(statusOf(benBrowser.post(`${path}/delete`, {}))).resolves.toBe(403);
    await expect(statusOf(benBrowser.post(`${path}/owner`, { owner: "ben" }))).resolves.toBe(403);
    await expect(statusOf(anaBrowser.post(path, { allowedHosts: "a.example" }))).resolves.toBe(403);
    await expect(statusOf(anaBrowser.post(`${path}/owner`, { owner: "ben" }))).resolves.toBe(403);
  });

  test("lets an admin allow hosts and transfer ownership, but not change who sees it", async () => {
    const { id, path } = await publish("Handover");
    await waitForText(adaBrowser, path, `<option value="ben">`);
    await expect(
      statusOf(adaBrowser.post(path, { allowedHosts: "cdn.example\r\nimg.example" })),
    ).resolves.toBe(303);
    await expect(read(adaBrowser, path)).resolves.toContain("cdn.example\nimg.example</textarea>");
    await expect(statusOf(adaBrowser.post(path, { visibility: "organization" }))).resolves.toBe(
      403,
    );
    await expect(statusOf(adaBrowser.post(`${path}/owner`, { owner: "nobody" }))).resolves.toBe(
      400,
    );
    await expect(statusOf(benBrowser.get(path))).resolves.toBe(404);
    await expect(statusOf(adaBrowser.post(`${path}/owner`, { owner: "ben" }))).resolves.toBe(303);
    await expect(statusOf(anaBrowser.get(`/a/${id}`))).resolves.toBe(404);
    await expect(read(benBrowser, path)).resolves.toContain("Owner: Ben.");
  });

  test("lets only an admin see storage and remove someone's access", async () => {
    const cy = { id: "cy", name: "Cy", role: "member" } as const;
    const cyBrowser = await service.browseAs(cy);
    const { path } = await publish("Not for Cy");
    const page = await waitForText(adaBrowser, "/people", `value="cy"`);
    expect(page).toMatch(/Using \d+\.\d MB of 1\.0 MB\./u);
    expect(page).not.toContain(`value="ada"`);

    const removal = { id: "cy", access: "removed" };
    await expect(statusOf(anaBrowser.get("/people"))).resolves.toBe(403);
    await expect(statusOf(anaBrowser.post("/people", removal))).resolves.toBe(403);
    await expect(statusOf(cyBrowser.get("/"))).resolves.toBe(200);
    await expect(statusOf(adaBrowser.post("/people", removal))).resolves.toBe(303);
    await expect(statusOf(cyBrowser.get("/"))).resolves.toBe(302);
    await expect(statusOf(adaBrowser.post(`${path}/owner`, { owner: "cy" }))).resolves.toBe(400);
  });

  test("moves someone's artifacts to the admin who removes them", async () => {
    const dee = { id: "dee", name: "Dee", role: "member" } as const;
    const client = openService(
      service.url,
      await connectPi(service.url, await service.approveAs(dee)),
    );
    const { artifactId } = await client.publish({
      target: { title: "Left behind", visibility: "private", lifetimeDays: 30 },
      entry: "index.md",
      notes: "",
      files: [{ path: "index.md", type: "text/markdown", bytes: new TextEncoder().encode("x") }],
    });
    await waitForText(adaBrowser, "/?scope=private&search=behind", artifactId);
    await expect(
      statusOf(adaBrowser.post("/people", { id: "dee", access: "removed" })),
    ).resolves.toBe(303);
    const page = await read(adaBrowser, `/manage/${artifactId}`);

    expect(page).toContain("Owner: Ada.");
    expect(page).toContain("Who can see it: Owner and admins.");
    await expect(statusOf(anaBrowser.get(`/manage/${artifactId}`))).resolves.toBe(404);
  });

  test("lets only an admin set the defaults for new artifacts", async () => {
    const client = openService(service.url, token);
    const defaults = { visibility: "organization", lifetimeDays: "90" };
    await expect(client.readDefaults()).resolves.toStrictEqual({
      visibility: "private",
      lifetimeDays: 30,
    });

    await expect(statusOf(anaBrowser.post("/defaults", defaults))).resolves.toBe(403);
    await expect(
      statusOf(adaBrowser.post("/defaults", defaults, "https://evil.example")),
    ).resolves.toBe(403);
    await expect(
      statusOf(adaBrowser.post("/defaults", { ...defaults, lifetimeDays: "366" })),
    ).resolves.toBe(400);
    await expect(statusOf(adaBrowser.post("/defaults", { visibility: "private" }))).resolves.toBe(
      400,
    );
    await expect(statusOf(adaBrowser.post("/defaults", defaults))).resolves.toBe(303);
    await expect(client.readDefaults()).resolves.toStrictEqual({
      visibility: "organization",
      lifetimeDays: 90,
    });
    await expect(read(adaBrowser, "/people")).resolves.toMatch(
      /value="organization" selected[\s\S]*value="90"/u,
    );
  });

  test("refuses forms sent from another site", async () => {
    const { path } = await publish("Forged");
    const origin = "https://evil.example";

    await expect(statusOf(anaBrowser.post(path, { title: "x" }, origin))).resolves.toBe(403);
    await expect(statusOf(anaBrowser.post(`${path}/delete`, {}, origin))).resolves.toBe(403);
    await expect(
      statusOf(adaBrowser.post("/people", { id: "ben", access: "removed" }, origin)),
    ).resolves.toBe(403);
    await expect(read(anaBrowser, path)).resolves.toContain("Forged");
  });
});
