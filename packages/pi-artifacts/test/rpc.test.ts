import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest.ts";
import { connectPi } from "../connect.ts";
import { openTokens } from "../tokens.ts";
import { startService } from "./local-service.ts";

const REPOSITORY = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const PI_PACKAGE = join(REPOSITORY, "node_modules/@earendil-works/pi-coding-agent");
const FIXTURE = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const TIMEOUT = 60_000;
const PUBLISH = [[{ name: "artifacts_publish", arguments: { path: "plan.md" } }]];
const FAKE_GITLEAKS = `#!/bin/sh
for arg; do
  case "$arg" in
    --report-path=*) printf '[]' > "\${arg#--report-path=}" ;;
  esac
done
`;
const ana = { id: "ana", name: "Ana", role: "member" } as const;

const decodeRow = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optional(Schema.String),
      method: Schema.optional(Schema.String),
      title: Schema.optional(Schema.String),
    }),
  ),
);

type Row = ReturnType<typeof decodeRow>;

let service: Awaited<ReturnType<typeof startService>>;
let root = "";

function launch(agent: string, mode: "rpc" | "json", ...prompt: ReadonlyArray<string>) {
  let output = "";
  const child = spawn(
    process.execPath,
    [
      join(PI_PACKAGE, readManifest(join(PI_PACKAGE, "package.json")).bin.pi),
      "--mode",
      mode,
      "-e",
      FIXTURE,
      "--no-mcp",
      "--no-approve",
      "--offline",
      "--no-session",
      "--model",
      "artifacts-e2e/scripted",
      ...prompt,
    ],
    {
      cwd: join(root, "acme"),
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        PI_ARTIFACTS_SCRIPT: join(agent, "script.json"),
        PI_ARTIFACTS_SNAPSHOT: join(agent, "snapshot.jsonl"),
      },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: TIMEOUT / 2,
    },
  );
  const closed = once(child, "close");
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });

  return {
    read: () => output,

    finish: async (): Promise<void> => {
      child.stdin.end();
      await closed;
    },

    send: (message: object): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    },

    waitFor: async (matches: (row: Row) => boolean): Promise<Row> =>
      vi.waitFor(
        () => {
          const lines = output.split("\n").slice(0, -1);
          const row = lines.map((line) => decodeRow(line)).find((item) => matches(item));
          assert.ok(row !== undefined);

          return row;
        },
        { timeout: TIMEOUT / 2, interval: 50 },
      ),

    stop: async (): Promise<void> => {
      child.kill();
      await closed;
    },
  };
}

async function prepare(name: string, script: ReadonlyArray<unknown>, url?: string) {
  const agent = join(root, name);
  mkdirSync(agent);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages: [REPOSITORY] }));
  writeFileSync(join(agent, "script.json"), JSON.stringify(script));

  if (url !== undefined) {
    writeFileSync(
      join(agent, "pi-artifacts.json"),
      JSON.stringify({ version: 2, destinations: [{ name: "Acme", url, roots: ["~/acme"] }] }),
    );
    const token = await connectPi(url, await service.approveAs(ana));
    await openTokens(join(agent, "pi-artifacts")).write(url, token);
  }

  return agent;
}

async function runPrompt(agent: string, message: string, confirmed?: boolean) {
  const pi = launch(agent, "rpc");

  try {
    pi.send({ id: "coffee", type: "prompt", message: "/coffee off" });
    await pi.waitFor(({ id }) => id === "coffee");
    pi.send({ id: "commands", type: "get_commands" });
    pi.send({ id: "prompt", type: "prompt", message });

    if (confirmed !== undefined) {
      const { id } = await pi.waitFor(
        ({ method, title }) => method === "confirm" && title === "Publish to Acme?",
      );
      pi.send({ type: "extension_ui_response", id, confirmed });
    }

    await pi.waitFor(({ type }) => type === "agent_settled");

    return pi.read();
  } finally {
    await pi.stop();
  }
}

describe("artifacts in a real Pi session", () => {
  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-artifacts-rpc-")));
    mkdirSync(join(root, "acme"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "acme/plan.md"), "# Ship it\n");
    writeFileSync(join(root, "bin/gitleaks"), FAKE_GITLEAKS, { mode: 0o755 });
    service = await startService();
  }, TIMEOUT);

  afterAll(async () => {
    await service.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "publishes a file once the person confirms, and not before",
    async () => {
      const agent = await prepare("agent", PUBLISH, service.url);
      const refused = await runPrompt(agent, "Publish plan.md.", false);
      expect(refused).toContain("The user didn't agree");
      expect(service.objects.size).toBe(0);

      const agreed = await runPrompt(agent, "Publish plan.md.", true);
      expect(agreed).toContain(`${service.url}/a/`);
      expect([...service.objects.values()].map(String)).toStrictEqual(["# Ship it\n"]);
    },
    TIMEOUT,
  );

  test(
    "refuses to publish when Pi runs without a person",
    async () => {
      const agent = await prepare("agent-alone", PUBLISH, service.url);
      const before = service.objects.size;
      const pi = launch(agent, "json", "Publish plan.md.");
      await pi.finish();

      expect(pi.read()).toContain("A person has to confirm this");
      expect(service.objects.size).toBe(before);
    },
    TIMEOUT,
  );

  test(
    "shows the model no tools before there is a destination, but offers the command",
    async () => {
      const agent = await prepare("agent-new", []);
      const output = await runPrompt(agent, "Hello.");

      expect(output).toContain('"name":"artifacts"');
      expect(readFileSync(join(agent, "snapshot.jsonl"), "utf8")).not.toContain(
        "artifacts_publish",
      );
    },
    TIMEOUT,
  );
});
