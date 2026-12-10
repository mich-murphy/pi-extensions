import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { READ_TOOL, SEARCH_TOOL } from "../search.ts";

const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));
const PI_PACKAGE = join(REPOSITORY, "node_modules/@earendil-works/pi-coding-agent");
const EXTENSION = fileURLToPath(new URL("../index.ts", import.meta.url));
const FIXTURE = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const TIMEOUT = 60_000;
const DETAIL = "/var/lib/pi/ledger-4471.jsonl";

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) })),
);
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.String) })),
);
const ToolEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.String,
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
  }),
});
const decodeEnd = Schema.decodeUnknownOption(ToolEnd);

function requests(record: string): Array<ReadonlyArray<string>> {
  return readFileSync(record, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => decodeRequest(line).tools);
}

describe("search_history in a real Pi session", () => {
  let root: string;
  let record: string;
  let client: RpcClient;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-search-rpc-")));
    const cwd = join(root, "project");
    const agent = join(root, "agent");
    const sessions = join(root, "sessions");
    for (const dir of [cwd, agent, sessions]) {
      mkdirSync(dir);
    }
    record = join(root, "requests.jsonl");
    writeFileSync(record, "");
    writeFileSync(
      join(agent, "settings.json"),
      JSON.stringify({ cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1 } }),
    );
    client = new RpcClient({
      cliPath: join(
        PI_PACKAGE,
        decodeManifest(readFileSync(join(PI_PACKAGE, "package.json"), "utf8")).bin.pi,
      ),
      cwd,
      env: {
        ...Object.fromEntries(Object.keys(process.env).map((key) => [key, ""])),
        HOME: root,
        TMPDIR: root,
        PATH: process.env.PATH ?? "",
        PI_CODING_AGENT_DIR: agent,
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        SEARCH_RPC_RECORD: record,
      },
      args: [
        "--no-extensions",
        "-e",
        EXTENSION,
        "-e",
        FIXTURE,
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-themes",
        "--no-approve",
        "--offline",
        "--session-dir",
        sessions,
        "--model",
        "search-offline/scripted",
      ],
    });
    await client.start();
  }, TIMEOUT);

  afterAll(async () => {
    await client.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "declares the tools only after a compaction and finds a summarised-away detail",
    async () => {
      await client.promptAndWait(`Write every ledger row to ${DETAIL}.`, undefined, TIMEOUT);
      await client.promptAndWait("Now tidy the tests.", undefined, TIMEOUT);
      const beforeCompaction = requests(record);

      expect(beforeCompaction.length).toBeGreaterThan(0);
      expect(beforeCompaction.flat()).not.toContain(SEARCH_TOOL);

      await client.compact();
      const events = await client.promptAndWait(`SEARCH "ledger-4471"`, undefined, TIMEOUT);
      const ends = events.flatMap((event) => Option.toArray(decodeEnd(event)));

      expect(requests(record).at(-1)).toStrictEqual(
        expect.arrayContaining([SEARCH_TOOL, READ_TOOL]),
      );
      expect(ends.map((end) => end.toolName)).toStrictEqual([SEARCH_TOOL]);
      expect(ends[0]?.result.content[0]?.text).toContain(DETAIL);
      expect(ends[0]?.result.content[0]?.text).toContain("· before compaction");
    },
    TIMEOUT,
  );
});
