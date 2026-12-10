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
import { ledgerPath } from "../ledger.ts";

const repository = fileURLToPath(new URL("../../..", import.meta.url));
const piPackage = join(repository, "node_modules/@earendil-works/pi-coding-agent");
const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const fixture = fileURLToPath(new URL("fixtures/scripted-model.ts", import.meta.url));
const manifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) })),
);

const ToolEnds = Schema.Struct({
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
const decodeEnd = Schema.decodeUnknownOption(ToolEnds);

export async function runPrompt(client: RpcClient, text: string) {
  const [events] = await Promise.all([client.collectEvents(5000), client.prompt(text)]);
  return events.flatMap((event) => {
    const end = decodeEnd(event);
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
}

export async function withRpc<T>(check: (fixture: ReturnType<typeof rpcFixture>) => Promise<T>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-feedback-rpc-contract-")));
  try {
    return await check(rpcFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function rpcFixture(root: string) {
  const cwd = join(root, "project");
  const agent = join(root, "agent");
  const sessions = join(root, "sessions");
  const script = join(root, "script.json");
  const snapshot = join(root, "snapshot.jsonl");
  for (const path of [cwd, agent, sessions]) {
    mkdirSync(path);
  }
  const cliPath = join(
    piPackage,
    manifest(readFileSync(join(piPackage, "package.json"), "utf8")).bin.pi,
  );
  const ledger = ledgerPath(agent);
  const piAssets = join(root, "pi-assets");
  symlinkSync(piPackage, piAssets, "junction");
  const env = {
    ...Object.fromEntries(Object.keys(process.env).map((key) => [key, ""])),
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    PATH: process.env.PATH ?? "",
    PI_CODING_AGENT_DIR: agent,
    PI_PACKAGE_DIR: piAssets,
    PI_FEEDBACK_SCRIPT: script,
    PI_FEEDBACK_SNAPSHOT: snapshot,
  };

  return {
    ledger,
    sessions,
    snapshot,
    script: (steps: ReadonlyArray<ReadonlyArray<unknown>>) => {
      writeFileSync(script, JSON.stringify(steps));
    },
    async start<T>(args: Array<string>, check: (client: RpcClient) => Promise<T>): Promise<T> {
      const client = new RpcClient({
        cliPath,
        cwd,
        env,
        args: [
          "--no-extensions",
          "-e",
          extension,
          "-e",
          fixture,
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
          "feedback-e2e/scripted",
          ...args,
        ],
      });
      try {
        await client.start();
        return await check(client);
      } finally {
        await client.stop();
      }
    },
  };
}
