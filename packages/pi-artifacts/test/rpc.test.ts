import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest.ts";
import { configPath, writeConfig } from "../config.ts";
import { startWorker } from "./local-worker.ts";

const REPOSITORY = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const PI_PACKAGE = join(REPOSITORY, "node_modules/@earendil-works/pi-coding-agent");
const FIXTURE = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const TIMEOUT = 60_000;

let worker: Awaited<ReturnType<typeof startWorker>>;
let root = "";

async function withPi(
  configured: boolean,
  run: (client: RpcClient, snapshot: string) => Promise<void>,
): Promise<void> {
  const agent = join(root, configured ? "agent" : "agent-new");
  const snapshot = join(agent, "snapshot.jsonl");
  const script = join(agent, "script.json");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [REPOSITORY] }));
  writeFileSync(
    script,
    JSON.stringify(
      configured ? [[{ name: "artifacts_publish", arguments: { path: "plan.md" } }]] : [],
    ),
  );

  if (configured) {
    writeConfig(configPath(agent), worker.config);
  }

  const client = new RpcClient({
    cliPath: join(PI_PACKAGE, readManifest(join(PI_PACKAGE, "package.json")).bin.pi),
    cwd: root,
    env: {
      ...Object.fromEntries(Object.keys(process.env).map((key) => [key, ""])),
      HOME: root,
      TMPDIR: root,
      PATH: process.env.PATH ?? "",
      PI_CODING_AGENT_DIR: agent,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      PI_ARTIFACTS_SCRIPT: script,
      PI_ARTIFACTS_SNAPSHOT: snapshot,
    },
    args: [
      "-e",
      FIXTURE,
      "--no-mcp",
      "--no-approve",
      "--offline",
      "--no-session",
      "--model",
      "artifacts-e2e/scripted",
    ],
  });

  try {
    await client.start();
    await client.prompt("/coffee off");
    await run(client, snapshot);
  } finally {
    await client.stop();
  }
}

describe("artifacts in a real Pi session", () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-rpc-")));
    writeFileSync(join(root, "plan.md"), "# Ship it\n");
    worker = await startWorker();
  });

  afterAll(async () => {
    await worker.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "the root package publishes a file when the model asks",
    async () => {
      await withPi(true, async (client) => {
        await client.promptAndWait("Publish plan.md.", undefined, TIMEOUT);
        const link = /http:[^\s"\\]+\/a\/[^\s"\\]+/u.exec(
          JSON.stringify(await client.getMessages()),
        );
        const page = await fetch(String(link?.[0]));

        await expect(page.text()).resolves.toContain("Ship it</h1>");
      });
    },
    TIMEOUT,
  );

  test(
    "the model sees no artifact tools before setup, but the command exists",
    async () => {
      await withPi(false, async (client, snapshot) => {
        await client.promptAndWait("Hello.", undefined, TIMEOUT);
        const commands = await client.getCommands();

        expect(commands.map(({ name }) => name)).toContain("artifacts");
        expect(readFileSync(snapshot, "utf8")).not.toContain("artifacts_publish");
      });
    },
    TIMEOUT,
  );
});
