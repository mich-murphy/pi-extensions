import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WORKFLOW } from "./fake-github.ts";
import { writeFakeGitleaks } from "./fake-gitleaks.ts";
import { RUNNER_SECRET, startService } from "./local-service.ts";

const COMMAND = fileURLToPath(new URL("../ci.ts", import.meta.url));
const TIMEOUT = 60_000;
const ana = { id: "ana", name: "Ana", role: "member" } as const;
const ada = { id: "ada", name: "Ada", role: "admin" } as const;

type Finished = { readonly failed: boolean; readonly stdout: string; readonly stderr: string };

let service: Awaited<ReturnType<typeof startService>>;
let root = "";

function onRunner(): Readonly<Record<string, string>> {
  return {
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: RUNNER_SECRET,
    ACTIONS_ID_TOKEN_REQUEST_URL: `${service.url}/runner-token?api-version=2.0`,
  };
}

async function run(args: ReadonlyArray<string>, environment = onRunner()): Promise<Finished> {
  const { promise, resolve } = Promise.withResolvers<Finished>();
  execFile(
    process.execPath,
    [COMMAND, ...args],
    {
      cwd: join(root, "checkout"),
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        ...environment,
      },
      timeout: TIMEOUT / 2,
    },
    (error, stdout, stderr) => {
      resolve({ failed: error !== null, stdout, stderr });
    },
  );

  return promise;
}

describe("publishing from a GitHub workflow", () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-ci-")));
    writeFakeGitleaks(join(root, "bin"));
    mkdirSync(join(root, "checkout/site"), { recursive: true });
    writeFileSync(join(root, "checkout/site/index.html"), "<title>Site</title>");
    writeFileSync(join(root, "checkout/leak.md"), "FAKE_TOKEN");
    writeFileSync(join(root, "outside.md"), "# Outside");
    service = await startService();
  }, TIMEOUT);

  afterAll(async () => {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "publishes a folder, then a new version at the same link",
    async () => {
      const options = ["--title", "Nightly", "--visibility", "organization", "--notes", "Build 1"];
      const first = await run([service.url, "site", ...options]);
      expect(first).toMatchObject({ failed: false, stderr: "" });
      expect(first.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/a\/[\w-]{22}\n$/u);

      const id = first.stdout.trim().slice(-22);
      const second = await run([service.url, "site", "--id", id, "--notes", "Build 2"]);
      expect(second.stdout).toBe(first.stdout);

      const browser = await service.browseAs(ana);
      const page = await browser.get(`/manage/${id}`);
      const text = await page.text();
      expect(text).toContain("<title>Nightly</title>");
      expect(text).toContain("Owner: Docs build.");
      expect(text).toContain("Build 1");
      expect(text).toContain("Build 2");
    },
    TIMEOUT,
  );

  test(
    "publishes nothing when something is wrong",
    async () => {
      const before = service.objects.size;
      const { url } = service;
      const refusals = await Promise.all([
        run([url, "leak.md"]),
        run([url, "../outside.md"]),
        run([url, "site", "--id", "a".repeat(22), "--title", "x"]),
        run([url]),
        run(["http://artifacts.acme.example", "site"]),
        run([url, "site"], {}),
        run([url, "site"], {
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "wrong",
          ACTIONS_ID_TOKEN_REQUEST_URL: `${url}/runner-token`,
        }),
      ]);

      expect(refusals.map(({ failed, stdout }) => [failed, stdout])).toStrictEqual(
        refusals.map(() => [true, ""]),
      );
      expect(refusals.map(({ stderr }) => stderr)).toStrictEqual([
        expect.stringContaining("Gitleaks found possible secrets: leak.md:1 (token)"),
        expect.stringContaining("isn't in a folder"),
        expect.stringContaining("Usage: node ci.ts"),
        expect.stringContaining("Usage: node ci.ts"),
        expect.stringContaining("Usage: node ci.ts"),
        expect.stringContaining("id-token: write"),
        expect.stringContaining("GitHub refused to issue a workflow token with status 401"),
      ]);
      expect(service.objects.size).toBe(before);
    },
    TIMEOUT,
  );

  test(
    "moves a workflow's artifacts to the admin who removes its access",
    async () => {
      const published = await run([service.url, "site", "--title", "Orphan"]);
      const id = published.stdout.trim().slice(-22);
      const admin = await service.browseAs(ada);
      const read = async (path: string): Promise<string> => {
        const response = await admin.get(path);

        return response.text();
      };
      await expect.poll(async () => read("/?scope=private&search=Orphan")).toContain(id);
      await expect(read(`/manage/${id}`)).resolves.toContain("Owner: Docs build.");

      await admin.post("/people", {
        id: `github:${WORKFLOW.repositoryId}:${WORKFLOW.workflow}`,
        access: "removed",
      });
      const refused = await run([service.url, "site", "--id", id]);

      await expect(read(`/manage/${id}`)).resolves.toContain("Owner: Ada.");
      expect(refused).toMatchObject({ failed: true, stdout: "" });
    },
    TIMEOUT,
  );
});
