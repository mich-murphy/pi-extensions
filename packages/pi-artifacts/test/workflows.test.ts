import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from "vitest";
import { WORKFLOW } from "./fake-github.ts";
import { startService } from "./local-service.ts";

const SETUP_TIMEOUT_MS = 30_000;
const MINUTE_MS = 60_000;
const ada = { id: "ada", name: "Ada", role: "admin" } as const;
const decodeToken = Schema.decodeUnknownSync(Schema.Struct({ token: Schema.String }));

let service: Awaited<ReturnType<typeof startService>>;

async function exchange(token: string): Promise<Response> {
  return fetch(`${service.url}/api/workflow-token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token }),
  });
}

async function openSession(): Promise<string> {
  const response = await exchange(await service.github.sign(service.url));

  return decodeToken(await response.json()).token;
}

async function send(token: string, method: string, path: string): Promise<number> {
  const { status } = await fetch(`${service.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    redirect: "manual",
  });

  return status;
}

describe("signing in from a GitHub workflow", () => {
  beforeAll(async () => {
    service = await startService();
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await service.stop();
  });

  test("accepts an approved workflow's token once, even when sent twice at once", async () => {
    const token = await service.github.sign(service.url);
    const responses = await Promise.all([exchange(token), exchange(token)]);
    const again = await exchange(token);

    expect(responses.map(({ status }) => status).toSorted((a, b) => a - b)).toStrictEqual([
      200, 403,
    ]);
    expect(again.status).toBe(403);
  });

  test.each([
    ["another repository", { repository_id: "43" }],
    ["another owner", { repository_owner_id: "8" }],
    ["another workflow file", { workflow_ref: WORKFLOW.workflow.replace("publish", "other") }],
    ["another branch", { ref: "refs/heads/other" }],
    ["an unprotected branch", { ref_protected: "false" }],
    ["a pull request", { event_name: "pull_request" }],
    ["an event that wasn't approved", { event_name: "schedule" }],
  ])("refuses %s", async (_name, claims) => {
    const response = await exchange(await service.github.sign(service.url, claims));

    expect(response.status).toBe(403);
  });

  test("refuses tokens that are forged, old, incomplete or meant for another service", async () => {
    const { sign } = service.github;
    const tokens = await Promise.all([
      sign(service.url, {}, { isForged: true }),
      sign(service.url, {}, { ageSeconds: 11 * 60 }),
      sign(service.url, { jti: undefined }),
      sign("https://artifacts.globex.example"),
    ]);
    const responses = await Promise.all(
      [...tokens, "nonsense"].map(async (token) => exchange(token)),
    );

    expect(responses.map(({ status }) => status)).toStrictEqual([400, 400, 400, 400, 400]);
  });

  test("lets a workflow publish and nothing else", async () => {
    const token = await openSession();
    const artifact = `/api/artifacts/${"a".repeat(22)}`;

    await expect(send(token, "GET", "/api/defaults")).resolves.toBe(200);
    await expect(send(token, "POST", "/api/uploads")).resolves.toBe(400);

    for (const [method, path] of [
      ["GET", "/api/me"],
      ["GET", "/api/people"],
      ["GET", "/api/artifacts"],
      ["GET", artifact],
      ["GET", `${artifact}/versions`],
      ["PATCH", artifact],
      ["DELETE", artifact],
    ] as const) {
      await expect(send(token, method, path)).resolves.toBe(401);
    }

    await expect(send(token, "GET", "/")).resolves.toBe(302);
  });

  test("ends a workflow's access after 15 minutes", async () => {
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const token = await openSession();
    const opened = Date.now();

    vi.setSystemTime(opened + 14 * MINUTE_MS);
    await expect(send(token, "GET", "/api/defaults")).resolves.toBe(200);
    vi.setSystemTime(opened + 15 * MINUTE_MS);
    await expect(send(token, "GET", "/api/defaults")).resolves.toBe(401);
  });

  test("lets an admin stop a workflow at once", async () => {
    const token = await openSession();
    const admin = await service.browseAs(ada);
    const id = `github:${WORKFLOW.repositoryId}:${WORKFLOW.workflow}`;
    const removed = await admin.post("/people", { id, access: "removed" });
    const refused = await exchange(await service.github.sign(service.url, { jti: randomUUID() }));

    expect(removed.status).toBe(303);
    expect(refused.status).toBe(403);
    await expect(send(token, "GET", "/api/defaults")).resolves.toBe(401);
  });
});
