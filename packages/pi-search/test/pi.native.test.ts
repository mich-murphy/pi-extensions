import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env, execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { RpcClient, SessionManager } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { defined, heading, user } from "./history-fixture.ts";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const provider = fileURLToPath(new URL("fixtures/offline-provider.ts", import.meta.url));
const cli = join(repo, "node_modules/.bin/pi");
const secret = "The ledger seal is ACORN-395.";
const query = "/ACORN-395/";
const historyNames = ["search_history", "read_history"];
const searchCall = { name: "search_history", arguments: { query } };
const promptTimeout = 15_000;
const nativeTestTimeout = 45_000;

const snapshotSchema = Schema.Struct({
  tools: Schema.Array(Schema.String),
  messages: Schema.Array(Schema.Json),
});
const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(snapshotSchema));
const toolEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.String,
  isError: Schema.Boolean,
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  }),
});
const decodeEnd = Schema.decodeUnknownOption(toolEnd);
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

type Call = { name: string; arguments: Record<string, string> };
type Sandbox = {
  cwd: string;
  sessions: string;
  settings: string;
  script: string;
  snapshot: string;
  home: string;
  agent: string;
};

async function sandbox(run: (box: Sandbox) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-search-rpc-")));
  try {
    const [cwd = "", sessions = "", home = "", agent = ""] = [
      "project",
      "sessions",
      "home",
      "agent",
    ].map((name) => {
      const dir = join(root, name);
      mkdirSync(dir);
      return dir;
    });
    const script = join(root, "script.json");
    writeFileSync(script, "[]");
    await run({
      cwd,
      sessions,
      home,
      agent,
      script,
      settings: join(agent, "settings.json"),
      snapshot: join(root, "model.jsonl"),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function offlinePi(
  box: Sandbox,
  mode: "off" | "only",
  scope: "root" | "search-only",
  args: ReadonlyArray<string>,
  run: (client: RpcClient) => Promise<void>,
) {
  writeFileSync(
    box.settings,
    JSON.stringify({
      packages:
        scope === "root" ? [repo] : [{ source: repo, extensions: ["packages/pi-search/index.ts"] }],
      compaction: { enabled: false, keepRecentTokens: 1 },
      codemode: { mode },
    }),
  );
  const client = new RpcClient({
    cliPath: cli,
    cwd: box.cwd,
    env: {
      ...Object.fromEntries(Object.keys(env).map((key) => [key, ""])),
      PATH: dirname(execPath),
      HOME: box.home,
      PI_CODING_AGENT_DIR: box.agent,
      SEARCH_SCRIPT: box.script,
      SEARCH_SNAPSHOTS: box.snapshot,
    },
    args: [
      "--offline",
      "--no-approve",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-context-files",
      "--no-themes",
      "--session-dir",
      box.sessions,
      "--model",
      "search-pilot/scripted",
      "-e",
      provider,
      ...args,
    ],
  });
  try {
    await client.start();
    if (scope === "root") {
      await expectRootPackage(client);
    }
    await run(client);
  } finally {
    await client.stop();
  }
}

async function expectRootPackage(client: RpcClient) {
  await expect(client.prompt("/coffee off")).resolves.toBe("handled");
  const commands = await client.getCommands();
  expect(
    commands.filter(({ source }) => source === "extension").map(({ name }) => name),
  ).toStrictEqual(
    expect.arrayContaining([
      "claude",
      "coffee",
      "feedback",
      "peers",
      "retry",
      "scrollback",
      "search",
      "skills",
      "vim",
    ]),
  );
}

function snapshots(box: Sandbox) {
  return readFileSync(box.snapshot, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => decodeSnapshot(line));
}

async function scriptedPrompt(box: Sandbox, client: RpcClient, prompt: string, call: Call) {
  const messages = await client.getMessages();
  const index = messages.filter(({ role }) => role === "assistant").length;
  writeFileSync(box.script, JSON.stringify([...Array.from({ length: index }, () => []), [call]]));
  return client.promptAndWait(prompt, undefined, promptTimeout);
}

function successfulResult(events: ReadonlyArray<unknown>, name: string) {
  const matching = events
    .map((event) => decodeEnd(event))
    .flatMap((end) => (end._tag === "Some" && end.value.toolName === name ? [end.value] : []));
  expect(matching).toHaveLength(1);
  const [end] = matching;
  assert.ok(end);
  const text = end.result.content.map((part) => part.text).join("\n");
  assert.equal(end.isError, false, text);
  return text;
}

function expectDirectTools(
  snapshot: ReturnType<typeof snapshots>[number] | undefined,
  names: ReadonlyArray<string>,
) {
  assert.ok(snapshot);
  expect(snapshot.tools.filter((tool) => historyNames.includes(tool))).toStrictEqual(names);
}

function seed(box: Sandbox, compacted: boolean) {
  const manager = SessionManager.create(box.cwd, box.sessions);
  const id = user(manager, secret);
  manager.appendMessage(fauxAssistantMessage("Acknowledged.", { timestamp: 0 }));
  if (compacted) {
    manager.appendCompaction("The conversation recorded a detail.", null, 50);
  }
  const file = defined(manager.getSessionFile());
  return { file, id };
}

function expectSearchText(text: string, id: string, timestamp: string) {
  expect(text).toBe(
    `1 matching parts; top 1 by relevance:\n\n${heading(id, timestamp, "user", true)}\n  ${secret}`,
  );
}

function lastUser(file: string, sessions: string) {
  const entry = SessionManager.open(file, sessions)
    .getBranch()
    .findLast((part) => part.type === "message" && part.message.role === "user");
  assert.ok(entry);
  return entry;
}

describe("Pi offers history to an offline model", () => {
  test.concurrent(
    "root-package tools appear after real compaction and disappear after /search off",
    async () => {
      await sandbox(async (box) => {
        await offlinePi(box, "off", "root", [], async (client) => {
          await client.promptAndWait(secret, undefined, promptTimeout);
          expectDirectTools(snapshots(box)[0], []);
          const state = await client.getState();
          const original = lastUser(defined(state.sessionFile), box.sessions);
          await client.promptAndWait("This is the current turn.", undefined, promptTimeout);
          await client.compact();
          const firstSearchRequest = snapshots(box).length;
          expectSearchText(
            successfulResult(
              await scriptedPrompt(box, client, "Recover the ledger seal.", searchCall),
              "search_history",
            ),
            original.id,
            original.timestamp,
          );
          const after = snapshots(box)[firstSearchRequest];
          expectDirectTools(after, historyNames);
          expect(JSON.stringify(after?.messages)).not.toContain("ACORN-395");
          await expect(client.prompt("/search off")).resolves.toBe("handled");
          await client.promptAndWait("Continue without history.", undefined, promptTimeout);
          expectDirectTools(snapshots(box).at(-1), []);
        });
      });
    },
    nativeTestTimeout,
  );

  test.concurrent(
    "a fully compacted reopened session offers exactly the history tools at first request",
    async () => {
      await sandbox(async (box) => {
        const { file, id } = seed(box, true);
        const { timestamp } = lastUser(file, box.sessions);
        await offlinePi(
          box,
          "off",
          "search-only",
          ["--no-builtin-tools", "--session", file],
          async (client) => {
            expectSearchText(
              successfulResult(
                await scriptedPrompt(box, client, "Recover the ledger seal.", searchCall),
                "search_history",
              ),
              id,
              timestamp,
            );
            const [first] = snapshots(box);
            expect(first?.tools).toStrictEqual(historyNames);
            expect(JSON.stringify(first?.messages)).not.toContain("ACORN-395");
          },
        );
      });
    },
    nativeTestTimeout,
  );

  test.concurrent(
    "codemode-only catalogs both history tools under history and excludes its own script",
    async () => {
      await sandbox(async (box) => {
        const { file, id } = seed(box, false);
        await offlinePi(
          box,
          "only",
          "root",
          ["-e", "builtin:codemode", "--tools", "+codemode", "--session", file],
          async (client) => {
            await client.promptAndWait("Keep this current turn.", undefined, promptTimeout);
            expectDirectTools(snapshots(box)[0], []);
            await client.compact();
            const firstScriptRequest = snapshots(box).length;
            const question = "Is ACORN-395 the earlier seal? Use the catalog to check.";
            const events = await scriptedPrompt(box, client, question, {
              name: "codemode",
              arguments: {
                code: [
                  'const catalog = await describeNamespace("history");',
                  `const all = await tools.search_history({query:${JSON.stringify(query)}});`,
                  `const prior = await tools.search_history({query:${JSON.stringify(query)}, priorUserOnly:true});`,
                  "const read = await tools.read_history({id:prior.hits[0].id,after:0});",
                  "return {namespace:catalog.name, tools:catalog.tools, all: all.hits.map(({id,excerpt,beforeCompaction}) => ({id,excerpt,beforeCompaction})), total: all.total, prior: prior.hits.map(({id,score}) => ({id,score})), priorTotal: prior.total, read: read.parts.map(({id,text,beforeCompaction,truncated}) => ({id,text,beforeCompaction,truncated})), found: read.found};",
                ].join("\n"),
              },
            });
            const after = snapshots(box)[firstScriptRequest];
            expectDirectTools(after, []);
            expect(after?.tools).toContain("codemode");
            const current = lastUser(file, box.sessions);
            const output = successfulResult(events, "codemode");
            const json = output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1);
            expect(parseJson(json)).toStrictEqual({
              namespace: "history",
              tools: historyNames,
              all: [
                { id: current.id, excerpt: question, beforeCompaction: false },
                { id, excerpt: secret, beforeCompaction: true },
              ],
              total: 2,
              prior: [{ id, score: 1 }],
              priorTotal: 1,
              read: [{ id, text: secret, beforeCompaction: true, truncated: false }],
              found: true,
            });
          },
        );
      });
    },
    nativeTestTimeout,
  );
});
