import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { readManifest } from "../../../test-support/pi-manifest.js";
import { registerTools } from "../adapter/tools.js";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
const piPackage = join(repository, "node_modules/@earendil-works/pi-coding-agent");
const fixture = fileURLToPath(new URL("fixtures/codemode-rpc.ts", import.meta.url));
const directOnlyNote = "Not callable from codemode scripts; call it directly.";
const takeGuideline =
  "To wait for a peer's reply, call peers_take with waitSeconds (30-120 is typical) instead of polling or sleeping.";

const Snapshot = Schema.fromJsonString(
  Schema.Struct({
    systemPrompt: Schema.String,
    sections: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
    tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String })),
  }),
);
const decodeSnapshot = Schema.decodeUnknownSync(Snapshot);

const ToolEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolName: Schema.String,
  isError: Schema.Boolean,
  parentToolCallId: Schema.optionalKey(Schema.String),
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
    structuredContent: Schema.optionalKey(Schema.Unknown),
  }),
});
const decodeToolEnd = Schema.decodeUnknownOption(ToolEnd);

const ScriptResult = Schema.fromJsonString(
  Schema.Struct({
    api: Schema.String,
    listed: Schema.Unknown,
  }),
);
const decodeScriptResult = Schema.decodeUnknownSync(ScriptResult);

function listOutputSchema(): TSchema {
  let found: TSchema | undefined;
  registerTools(
    {
      registerTool: (tool) => {
        if (tool.name === "peers_list") {
          found = tool.outputSchema;
        }
      },
    },
    () => undefined,
  );

  if (found === undefined) {
    throw new Error("Expected peers_list to declare outputSchema");
  }

  return found;
}

function readFirstSnapshot(path: string) {
  const [first] = readFileSync(path, "utf8").trim().split("\n");

  if (first === undefined || first === "") {
    throw new Error("Expected at least one model request snapshot");
  }

  return decodeSnapshot(first);
}

function codemodeSectionOf(snapshot: ReturnType<typeof decodeSnapshot>): string {
  const section = snapshot.sections.codemode;

  if (typeof section !== "string") {
    throw new TypeError("Expected codemode section in system prompt");
  }

  return section;
}

function parseScriptOutput(text: string | undefined) {
  const jsonLine = text?.split("\n").find((line) => line.startsWith('{"api":'));

  if (jsonLine === undefined) {
    throw new Error(`Expected JSON script output in: ${text ?? ""}`);
  }

  return decodeScriptResult(jsonLine);
}

type CodemodeSettings = { readonly codemode: { readonly mode: "on" | "only" } };
type ScriptCall = {
  readonly name: string;
  readonly arguments: Readonly<Record<string, string>>;
};

async function runScenario(
  settings: CodemodeSettings,
  steps: ReadonlyArray<ReadonlyArray<ScriptCall>>,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-peers-codemode-rpc-")));

  try {
    const cwd = join(root, "project");
    const agent = join(root, "agent");
    const script = join(root, "script.json");
    const snapshot = join(root, "snapshot.jsonl");
    const piAssets = join(root, "pi-assets");

    mkdirSync(cwd);
    mkdirSync(agent);
    symlinkSync(piPackage, piAssets, "junction");
    writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
    writeFileSync(script, JSON.stringify(steps));

    const cliPath = join(piPackage, readManifest(join(piPackage, "package.json")).bin.pi);

    const client = new RpcClient({
      cliPath,
      cwd,
      env: {
        ...Object.fromEntries(Object.keys(process.env).map((key) => [key, ""])),
        HOME: root,
        USERPROFILE: root,
        TMPDIR: root,
        PATH: process.env.PATH ?? "",
        PI_CODING_AGENT_DIR: agent,
        PI_PACKAGE_DIR: piAssets,
        PI_PEERS_RPC_SCRIPT: script,
        PI_PEERS_RPC_SNAPSHOT: snapshot,
      },
      args: [
        "--no-extensions",
        "-e",
        fixture,
        "-e",
        "builtin:codemode",
        "--tools",
        "+codemode",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-themes",
        "--no-approve",
        "--offline",
        "--no-session",
        "--model",
        "peers-e2e/scripted",
      ],
    });

    try {
      await client.start();
      const [events] = await Promise.all([
        client.collectEvents(10_000),
        client.prompt("List peers through codemode"),
      ]);

      const toolEnds = events.flatMap((event) => {
        const end = decodeToolEnd(event);

        if (end._tag === "None") {
          return [];
        }

        const { result, ...call } = end.value;

        return [
          {
            ...call,
            structured: result.structuredContent,
            text: result.content.map((part) => part.text ?? "").join("\n"),
          },
        ];
      });

      return { snapshot: readFirstSnapshot(snapshot), toolEnds };
    } finally {
      await client.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("real Pi codemode integration for pi-peers", () => {
  test("hides peers_list under peers namespace in only mode, runs it in scripts, and keeps direct tools declared", async () => {
    const code = [
      'const peersApi = await api("peers");',
      "const listed = await tools.peers_list({});",
      "return JSON.stringify({ api: peersApi, listed });",
    ].join("\n");

    const { snapshot, toolEnds } = await runScenario({ codemode: { mode: "only" } }, [
      [{ name: "codemode", arguments: { code } }],
      [],
    ]);

    const declaredNames = snapshot.tools.map(({ name }) => name);
    const byName = new Map(snapshot.tools.map((tool) => [tool.name, tool.description]));
    const codemodeSection = codemodeSectionOf(snapshot);

    expect(declaredNames).not.toContain("peers_list");
    expect(declaredNames).toContain("codemode");
    expect(declaredNames).toContain("peers_send");
    expect(declaredNames).toContain("peers_take");

    expect(byName.get("peers_send")).toContain(directOnlyNote);
    expect(byName.get("peers_take")).toContain(directOnlyNote);

    expect(codemodeSection).toContain("- peers: Discover and message other live Pi sessions.");
    expect(codemodeSection).toContain("### `peers_list`");
    expect(codemodeSection).not.toContain("### `peers_send`");
    expect(codemodeSection).not.toContain("### `peers_take`");

    expect(snapshot.systemPrompt).toContain(takeGuideline);

    const nestedList = toolEnds.find(({ toolName }) => toolName === "peers_list");
    const scriptRun = toolEnds.find(({ toolName }) => toolName === "codemode");

    expect(nestedList).toMatchObject({
      toolName: "peers_list",
      isError: false,
      parentToolCallId: "call-0-0",
      structured: {
        ok: true,
        peers: [
          { machine: "alpha", label: "Pi", self: true, restarted: false },
          { machine: "beta", label: "Builder", self: false, restarted: false },
        ],
      },
    });
    expect(scriptRun?.isError).toBe(false);

    const parsed = parseScriptOutput(scriptRun?.text);
    expect(parsed.api).toContain("peers_list");
    expect(parsed.listed).toStrictEqual(nestedList?.structured);

    const schema = listOutputSchema();
    expect(schema).toBeDefined();
    expect(Value.Check(schema, parsed.listed)).toBe(true);
  }, 20_000);

  test("keeps directOnly notes on peers_send and peers_take in default on mode", async () => {
    const { snapshot } = await runScenario({ codemode: { mode: "on" } }, [[]]);
    const byName = new Map(snapshot.tools.map((tool) => [tool.name, tool.description]));

    expect(byName.has("peers_list")).toBe(true);
    expect(byName.get("peers_list")).toContain("Codemode:");
    expect(byName.get("peers_send")).toContain(directOnlyNote);
    expect(byName.get("peers_take")).toContain(directOnlyNote);
    expect(snapshot.systemPrompt).toContain(takeGuideline);
  }, 20_000);
});
