import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startFakeHerdrServer } from "./fake-herdr.ts";
import type { FakeHerdrServer } from "./fake-herdr.ts";

const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));
const PI_PACKAGE = join(REPOSITORY, "node_modules/@earendil-works/pi-coding-agent");
const EXTENSION = join(REPOSITORY, "packages/pi-herdr/index.ts");
const FIXTURE = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const TIMEOUT = 60_000;

const Manifest = Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) });

const ToolEvent = Schema.Struct({
  type: Schema.Literals(["tool_execution_start", "tool_execution_end"]),
  toolCallId: Schema.String,
  toolName: Schema.String,
  parentToolCallId: Schema.optionalKey(Schema.String),
  isError: Schema.optionalKey(Schema.Boolean),
  result: Schema.optionalKey(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
      ),
    }),
  ),
});

type ToolEvent = typeof ToolEvent.Type;

const decodeToolEvent = Schema.decodeUnknownOption(ToolEvent);

const Snapshot = Schema.Struct({
  tools: Schema.Array(Schema.String),
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      sections: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
    }),
  ),
});

const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

const ScriptOutput = Schema.Struct({
  docsLength: Schema.Number,
  hasSplitSignature: Schema.Boolean,
  hasPromptSignature: Schema.Boolean,
  hasNamedPaneType: Schema.Boolean,
  hasDottedSnapshotApi: Schema.Boolean,
  callerPane: Schema.String,
  splitPane: Schema.String,
  readText: Schema.String,
});

const decodeScriptOutput = Schema.decodeUnknownSync(Schema.fromJsonString(ScriptOutput));

function cliPath(): string {
  const manifest = Schema.decodeUnknownSync(Schema.fromJsonString(Manifest))(
    readFileSync(join(PI_PACKAGE, "package.json"), "utf8"),
  );

  return join(PI_PACKAGE, manifest.bin.pi);
}

function readSnapshots(file: string) {
  return readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeSnapshot(line));
}

function codemodeSectionOf(snapshot: typeof Snapshot.Type | undefined): string | undefined {
  if (snapshot === undefined) {
    return undefined;
  }

  let section: string | undefined;

  for (const message of snapshot.messages) {
    if (message.role !== "system" || message.sections === undefined) {
      continue;
    }

    if (Object.hasOwn(message.sections, "codemode")) {
      section = message.sections.codemode ?? undefined;
    }
  }

  return section;
}

function collectToolEvent(seen: Array<ToolEvent>, event: unknown): void {
  const decoded = decodeToolEvent(event);

  if (decoded._tag === "Some") {
    seen.push(decoded.value);
  }
}

function findCodemodeEnd(seen: ReadonlyArray<ToolEvent>): ToolEvent | undefined {
  return seen.find((event) => event.type === "tool_execution_end" && event.toolName === "codemode");
}

function extractScriptOutput(event: ToolEvent | undefined) {
  const output = (event?.result?.content ?? []).map((part) => part.text ?? "").join("\n");
  const jsonLine = output.split("\n").find((line) => line.startsWith("{") && line.endsWith("}"));

  return decodeScriptOutput(jsonLine ?? "{}");
}

describe("pi-herdr codemode integration", () => {
  let root: string;
  let server: FakeHerdrServer;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-herdr-e2e-")));
    server = await startFakeHerdrServer();
  });

  afterAll(async () => {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  });

  test(
    "exposes the herdr namespace in codemode, fits api('herdr') signatures, and runs pane workflows",
    async () => {
      const workdir = join(root, "work");
      const agentDir = join(root, "agent");
      const scriptFile = join(root, "script.json");
      const snapshotFile = join(root, "snapshots.jsonl");
      mkdirSync(workdir, { recursive: true });
      mkdirSync(agentDir, { recursive: true });

      const codemodeScript = [
        'const docs = await api("herdr");',
        'const snapDocs = await api("herdr.snapshot");',
        "const snap = await tools.herdr.snapshot({});",
        'const split = await tools.herdr.pane_split({ direction: "right" });',
        'await tools.herdr.pane_run({ pane_id: split.pane.pane_id, command: "npm test" });',
        "const out = await tools.herdr.pane_read({ pane_id: split.pane.pane_id });",
        "return {",
        "  docsLength: docs.length,",
        '  hasSplitSignature: docs.includes("pane_split") && docs.includes("direction"),',
        '  hasPromptSignature: docs.includes("agent_prompt") && docs.includes("target"),',
        '  hasNamedPaneType: docs.includes("type PaneInfo ="),',
        '  hasDottedSnapshotApi: !snapDocs.includes("No matching tools") && snapDocs.includes("snapshot"),',
        "  callerPane: snap.caller.pane_id,",
        "  splitPane: split.pane.pane_id,",
        "  readText: out.read.text,",
        "};",
      ].join("\n");

      writeFileSync(
        scriptFile,
        JSON.stringify([[{ name: "codemode", arguments: { code: codemodeScript } }], []]),
      );

      const seen: Array<ToolEvent> = [];
      const client = new RpcClient({
        cliPath: cliPath(),
        cwd: workdir,
        env: {
          PI_CODING_AGENT_DIR: agentDir,
          PI_HERDR_SCRIPT: scriptFile,
          PI_HERDR_SNAPSHOT: snapshotFile,
          HERDR_ENV: "1",
          HERDR_SOCKET_PATH: server.socketPath,
          HERDR_WORKSPACE_ID: "w1",
          HERDR_TAB_ID: "w1:t1",
          HERDR_PANE_ID: "w1:p1",
        },
        args: [
          "--no-extensions",
          "-e",
          EXTENSION,
          "-e",
          FIXTURE,
          "-e",
          "builtin:codemode",
          "--no-mcp",
          "--no-skills",
          "--no-prompt-templates",
          "--no-context-files",
          "--no-themes",
          "--no-approve",
          "--offline",
          "--no-session",
          "--model",
          "herdr-e2e/scripted",
        ],
      });

      client.onEvent((event) => {
        collectToolEvent(seen, event);
      });

      try {
        await client.start();
        await client.promptAndWait("Run a codemode script against Herdr.");
      } finally {
        await client.stop();
      }

      const snapshots = readSnapshots(snapshotFile);
      expect(snapshots.length).toBeGreaterThanOrEqual(1);
      expect(snapshots[0]?.tools).toContain("codemode");
      expect(snapshots[0]?.tools).not.toContain("herdr__pane_split");
      expect(codemodeSectionOf(snapshots[0])).toContain("herdr");

      const codemodeEnd = findCodemodeEnd(seen);
      expect(codemodeEnd?.isError).toBe(false);
      const parsed = extractScriptOutput(codemodeEnd);
      expect(parsed.docsLength).toBeGreaterThan(1000);
      expect(parsed.hasSplitSignature).toBe(true);
      expect(parsed.hasPromptSignature).toBe(true);
      expect(parsed.hasNamedPaneType).toBe(true);
      expect(parsed.hasDottedSnapshotApi).toBe(true);
      expect(parsed.callerPane).toBe("w1:p1");
      expect(parsed.splitPane).toBe("w1:p2");
      expect(parsed.readText).toBe("all tests passed\n");
      expect(server.requests.map((request) => request.method)).toStrictEqual([
        "session.snapshot",
        "pane.split",
        "pane.send_input",
        "pane.read",
      ]);
    },
    TIMEOUT,
  );
});
