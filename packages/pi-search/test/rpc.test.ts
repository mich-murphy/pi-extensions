import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient, SessionManager } from "@earendil-works/pi-coding-agent";
import type { PackageSource } from "@earendil-works/pi-coding-agent";
import { Option, Schema } from "effect";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { EXPECTED_READ_OUTPUT, EXPECTED_SEARCH_OUTPUT } from "./fake-pi.ts";
import { user } from "./session.ts";

const SEARCH_TOOL = "search_history";
const READ_TOOL = "read_history";
const HISTORY_NAMESPACE = {
  name: "history",
  description: "Search and read entries from the current session's branch history.",
} as const;

const REPOSITORY = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const PI_PACKAGE = join(REPOSITORY, "node_modules/@earendil-works/pi-coding-agent");
const FIXTURE = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const TIMEOUT = 60_000;
const DETAIL = "/var/lib/pi/ledger-4471.jsonl";

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) })),
);
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      tools: Schema.Array(Schema.String),
      descriptions: Schema.Record(Schema.String, Schema.String),
      codemode: Schema.NullOr(Schema.String),
    }),
  ),
);
const ToolEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.String,
  isError: Schema.optionalKey(Schema.Boolean),
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
    structuredContent: Schema.optionalKey(Schema.Unknown),
  }),
});
const decodeEnd = Schema.decodeUnknownOption(ToolEnd);

const decodeScriptResult = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      found: Schema.Struct({
        total: Schema.Number,
        hits: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            source: Schema.String,
            timestamp: Schema.String,
            beforeCompaction: Schema.Boolean,
            score: Schema.Number,
            excerpt: Schema.String,
          }),
        ),
      }),
      entry: Schema.Struct({
        found: Schema.Boolean,
        truncated: Schema.Boolean,
        parts: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            source: Schema.String,
            timestamp: Schema.String,
            beforeCompaction: Schema.Boolean,
            text: Schema.String,
            truncated: Schema.Boolean,
          }),
        ),
      }),
    }),
  ),
);

function requests(record: string) {
  return readFileSync(record, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => decodeRequest(line));
}

type TestSettings = {
  packages: Array<PackageSource>;
  cacheWarming: string;
  compaction: { enabled: boolean; keepRecentTokens: number };
  codemode?: { mode: "on" | "only" };
};

async function withSession<T>(
  options: {
    readonly codemodeMode?: "on" | "only";
    readonly extraArgs?: ReadonlyArray<string>;
    readonly resumeCompacted?: boolean;
  },
  run: (session: { readonly client: RpcClient; readonly record: string }) => Promise<T>,
): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-search-rpc-")));
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  const sessions = join(root, "sessions");
  for (const dir of [cwd, agent, sessions]) {
    mkdirSync(dir);
  }
  const record = join(root, "requests.jsonl");
  writeFileSync(record, "");
  const settings: TestSettings = {
    packages: [
      options.resumeCompacted === true
        ? { source: REPOSITORY, extensions: ["packages/pi-search/index.ts"] }
        : REPOSITORY,
    ],
    cacheWarming: "off",
    compaction: { enabled: false, keepRecentTokens: 1 },
  };
  if (options.codemodeMode !== undefined) {
    settings.codemode = { mode: options.codemodeMode };
  }
  writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
  const sessionArgs = [];
  if (options.resumeCompacted === true) {
    const session = SessionManager.create(cwd, sessions);
    user(session, `Deliver the report to ${DETAIL}.`);
    session.appendCompaction("A destination was chosen.", null, 100);
    const file = session.getSessionFile();
    if (file === undefined) {
      throw new Error("Expected a saved session");
    }
    sessionArgs.push("--session", file);
  }
  const client = new RpcClient({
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
      ...sessionArgs,
      ...(options.extraArgs ?? []),
    ],
  });

  try {
    await client.start();
    if (options.resumeCompacted !== true) {
      await client.prompt("/coffee off");
    }
    const commands = await client.getCommands();
    expect(commands.find(({ name }) => name === "search")).toMatchObject({
      source: "extension",
      sourceInfo: { source: REPOSITORY, origin: "package", scope: "user" },
    });
    return await run({ client, record });
  } finally {
    await client.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

function expectOnlyToolsHidden(request: ReturnType<typeof decodeRequest> | undefined): void {
  expect(request?.tools).toContain("codemode");
  expect(request?.tools).not.toContain(SEARCH_TOOL);
  expect(request?.tools).not.toContain(READ_TOOL);
}

function expectStructuredScriptResult(
  ends: ReadonlyArray<Schema.Schema.Type<typeof ToolEnd>>,
): void {
  const searchEnd = ends.find((end) => end.toolName === SEARCH_TOOL);
  const readEnd = ends.find((end) => end.toolName === READ_TOOL);
  const codemodeEnd = ends.find((end) => end.toolName === "codemode");
  const returned = decodeScriptResult(codemodeEnd?.result.content[1]?.text);
  const [hit] = returned.found.hits;
  const [part] = returned.entry.parts;

  expect(Value.Check(EXPECTED_SEARCH_OUTPUT, searchEnd?.result.structuredContent)).toBe(true);
  expect(Value.Check(EXPECTED_READ_OUTPUT, readEnd?.result.structuredContent)).toBe(true);
  expect(Value.Check(EXPECTED_SEARCH_OUTPUT, returned.found)).toBe(true);
  expect(Value.Check(EXPECTED_READ_OUTPUT, returned.entry)).toBe(true);
  expect(codemodeEnd?.isError).toBe(false);
  expect(returned.found.hits.map(({ source }) => source)).not.toContain("tool_call");
  expect(hit).toMatchObject({ source: "user", beforeCompaction: true });
  expect(hit?.excerpt).toContain(DETAIL);
  expect(returned.entry).toMatchObject({ found: true, truncated: false });
  expect(part).toMatchObject({ id: hit?.id, beforeCompaction: true });
  expect(part?.text).toContain(DETAIL);
}

describe("search_history in a real Pi session", () => {
  test(
    "the root package exposes history only after compaction and respects /search off",
    async () => {
      await withSession({}, async ({ client, record }) => {
        await client.promptAndWait(`Write every ledger row to ${DETAIL}.`, undefined, TIMEOUT);
        await client.promptAndWait("Now tidy the tests.", undefined, TIMEOUT);
        const beforeCompaction = requests(record);

        expect(beforeCompaction.length).toBeGreaterThan(0);
        expect(beforeCompaction.flatMap((req) => req.tools)).not.toContain(SEARCH_TOOL);
        expect(beforeCompaction.flatMap((req) => req.tools)).not.toContain(READ_TOOL);
        expect(JSON.stringify(await client.getMessages())).toContain(DETAIL);

        await client.compact();
        expect(JSON.stringify(await client.getMessages())).not.toContain(DETAIL);
        const events = await client.promptAndWait(`SEARCH "ledger-4471"`, undefined, TIMEOUT);
        const ends = events.flatMap((event) => Option.toArray(decodeEnd(event)));

        expect(requests(record).at(-1)?.tools).toStrictEqual(
          expect.arrayContaining([SEARCH_TOOL, READ_TOOL]),
        );
        expect(ends.map((end) => end.toolName)).toStrictEqual([SEARCH_TOOL]);
        expect(ends[0]?.result.content[0]?.text).toContain(DETAIL);
        expect(ends[0]?.result.content[0]?.text).toContain("· before compaction");
        expect(Value.Check(EXPECTED_SEARCH_OUTPUT, ends[0]?.result.structuredContent)).toBe(true);

        await expect(client.prompt("/search off")).resolves.toBe("handled");
        await client.promptAndWait("Carry on.", undefined, TIMEOUT);
        const disabled = requests(record).at(-1);
        expect(disabled?.tools).toContain("read");
        expect(disabled?.tools).not.toContain(SEARCH_TOOL);
        expect(disabled?.tools).not.toContain(READ_TOOL);
      });
    },
    TIMEOUT,
  );

  test(
    "retrieves an omitted detail on opening a fully compacted session with no built-in tools",
    async () => {
      await withSession(
        { resumeCompacted: true, extraArgs: ["--no-builtin-tools"] },
        async ({ client, record }) => {
          expect(JSON.stringify(await client.getMessages())).not.toContain(DETAIL);
          const events = await client.promptAndWait('SEARCH "report"', undefined, TIMEOUT);
          const ends = events.flatMap((event) => Option.toArray(decodeEnd(event)));

          expect(requests(record)[0]?.tools.toSorted()).toStrictEqual([READ_TOOL, SEARCH_TOOL]);
          expect(ends.map((end) => end.toolName)).toStrictEqual([SEARCH_TOOL]);
          expect(ends[0]?.isError).toBe(false);
          expect(ends[0]?.result.content[0]?.text).toContain(DETAIL);
        },
      );
    },
    TIMEOUT,
  );

  test(
    "hides the tools under codemode.mode only, lists them under history, and returns structured output to scripts",
    async () => {
      await withSession(
        {
          codemodeMode: "only",
          extraArgs: ["-e", "builtin:codemode", "--tools", "+codemode"],
        },
        async ({ client, record }) => {
          await client.promptAndWait(`Write every ledger row to ${DETAIL}.`, undefined, TIMEOUT);
          await client.promptAndWait("Now tidy the tests.", undefined, TIMEOUT);
          const before = requests(record).at(-1);
          expectOnlyToolsHidden(before);
          expect(before?.codemode).not.toContain(SEARCH_TOOL);

          await client.compact();
          const script = [
            `const found = await tools.search_history({ query: '"ledger-4471"' });`,
            `const prior = await tools.search_history({ query: 'ledger', priorUserOnly: true });`,
            `if (prior.total !== 1 || prior.hits[0].id !== found.hits[0].id) throw Error("unexpected prior user result");`,
            `const entry = await tools.read_history({ id: found.hits[0].id, after: 0 });`,
            `return { found, entry };`,
          ].join("\n");
          const events = await client.promptAndWait(`CODEMODE ${script}`, undefined, TIMEOUT);
          const ends = events.flatMap((event) => Option.toArray(decodeEnd(event)));
          const after = requests(record).at(-1);

          expectOnlyToolsHidden(after);
          expect(after?.codemode).toContain(HISTORY_NAMESPACE.name);
          expect(after?.codemode).toContain(SEARCH_TOOL);
          expect(after?.codemode).toContain(READ_TOOL);
          expectStructuredScriptResult(ends);
        },
      );
    },
    TIMEOUT,
  );
});
