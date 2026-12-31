import assert from "node:assert/strict";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { Check } from "typebox/value";
import { describe, expect, onTestFinished, test } from "vitest";
import { bounded, trackChildren } from "./onboarding/support.native.js";
import { journal } from "./support/journal.js";
import { sandbox } from "./support/sandbox.js";
import { toolSession } from "./support/tool-session.js";

const cli = fileURLToPath(new URL("../../../node_modules/.bin/pi", import.meta.url));
const toolsPath = fileURLToPath(new URL("../adapter/tools.ts", import.meta.url));
const aliasesPath = fileURLToPath(new URL("../adapter/aliases.ts", import.meta.url));
const handlesPath = fileURLToPath(new URL("../adapter/handles.ts", import.meta.url));
const modelPath = fileURLToPath(
  new URL("../../../test-support/scripted-model.ts", import.meta.url),
);
const waitGuideline =
  "To wait for a peer's reply, call peers_take with waitSeconds (30-120 is typical) instead of polling or sleeping.";
const directOnly = " Not callable from codemode scripts; call it directly.";
const builtinFixture = `
import { registerTools } from ${JSON.stringify(toolsPath)};
import { MessageAliases } from ${JSON.stringify(aliasesPath)};
import { Handles } from ${JSON.stringify(handlesPath)};
import { registerScriptedProvider } from ${JSON.stringify(modelPath)};
export default function (pi) {
  registerScriptedProvider(pi, { provider: "peers-scripted", api: "peers-scripted", scriptEnv: "PEERS_SCRIPT", snapshotEnv: "PEERS_SNAPSHOT" });
  const peer = { machineId: "alpha", sessionId: "me", runtimeNonce: "${"a".repeat(32)}" };
  const worker = { machineId: "beta", sessionId: "worker", runtimeNonce: "${"b".repeat(32)}" };
  const session = {
    peer,
    config: { machineId: "alpha", socketPath: "/dev/null/unreachable", label: "Pi", scopeIds: ["team"], policies: [{ machineId: "beta", scopeId: "team", permissions: ["discover"] }] },
    handles: new Handles(), aliases: new MessageAliases(),
    client: {
      status: () => ({ connected: true }), isClosed: () => false,
      recoverForTool: async () => undefined, effectiveScopes: () => new Set(["team"]), linkDown: () => false,
      discover: async (scopes) => {
        if (JSON.stringify(scopes) !== '["team"]') throw new Error("Unexpected discovery scope");
        return { v: 2, op: "result", forOp: "discover", rid: "${"c".repeat(32)}", outcome: { tag: "ok", value: { watching: false, peers: [
          { peer, label: "Pi", scopeIds: ["team"] },
          { peer: worker, label: "Builder", scopeIds: ["team"] },
        ] } } };
      },
    },
    send: () => { throw new Error("Fixture must not send"); },
    take: () => { throw new Error("Fixture must not take"); },
    waitForMessage: () => { throw new Error("Fixture must not wait"); },
  };
  registerTools(pi, () => session);
}
`;

const tool = Schema.Struct({ name: Schema.String, description: Schema.String });
const system = Schema.Struct({
  role: Schema.Literal("system"),
  content: Schema.String,
  sections: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  toolsAdded: Schema.optionalKey(Schema.Array(tool)),
});
const decodeSnapshot = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      messages: Schema.Array(Schema.Union([system, Schema.Struct({ role: Schema.String })])),
    }),
  ),
);
const isSystem = Schema.is(system);
const decodeRpc = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optionalKey(Schema.String),
      success: Schema.optionalKey(Schema.Boolean),
      toolName: Schema.optionalKey(Schema.String),
      toolCallId: Schema.optionalKey(Schema.String),
      parentToolCallId: Schema.optionalKey(Schema.String),
      isError: Schema.optionalKey(Schema.Boolean),
      result: Schema.optionalKey(
        Schema.Struct({
          content: Schema.Array(
            Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
          ),
          structuredContent: Schema.optionalKey(Schema.Unknown),
        }),
      ),
    }),
  ),
);
const decodeReturned = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ api: Schema.String, list: Schema.Unknown })),
);

async function runPi(
  box: Awaited<ReturnType<typeof sandbox>>,
  children: ReturnType<typeof trackChildren>,
  fixture: string,
  mode: "only" | "on",
  script: Array<Array<{ name: string; arguments: { code: string } }>>,
) {
  const cwd = join(box.root, mode);
  const agentDir = join(cwd, "agent");
  const home = join(cwd, "home");
  const tmp = join(cwd, "tmp");
  const scriptPath = join(cwd, "script.json");
  const snapshot = join(cwd, "snapshots.jsonl");
  await mkdir(cwd, { mode: 0o700 });
  await Promise.all([agentDir, home, tmp].map(async (dir) => mkdir(dir, { mode: 0o700 })));
  await Promise.all([
    writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ codemode: { mode }, retry: { enabled: false } }),
    ),
    writeFile(scriptPath, JSON.stringify(script)),
  ]);
  const child = children.spawn(
    process.execPath,
    [
      cli,
      "--mode",
      "rpc",
      "--offline",
      "--no-session",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--provider",
      "peers-scripted",
      "--model",
      "scripted",
      "--tools",
      "codemode,peers_list,peers_send,peers_take",
      "-e",
      fixture,
    ],
    {
      cwd,
      env: {
        HOME: home,
        PI_CODING_AGENT_DIR: agentDir,
        TMPDIR: tmp,
        PATH: "/usr/bin:/bin",
        LANG: "C",
        PEERS_SCRIPT: scriptPath,
        PEERS_SNAPSHOT: snapshot,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const started = children.starts.at(-1);
  assert(started?.child === child && child.stdin && child.stdout && child.stderr);
  const events = journal<ReturnType<typeof decodeRpc>>();
  let incomplete = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr += text;
  });
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    const lines = (incomplete + text).split("\n");
    incomplete = lines.pop() ?? "";
    try {
      for (const line of lines) {
        const event = decodeRpc(line);
        assert(event.type !== "extension_error", line);
        events.record(event);
      }
    } catch (error) {
      events.fail(new Error("Pi RPC output failed", { cause: error }));
    }
  });
  void started.exited.then((exit) => {
    events.fail(new Error(`Pi RPC exited ${JSON.stringify(exit)}: ${stderr}`));
    return undefined;
  }, events.fail);
  child.stdin.on("error", events.fail);
  child.stdin.write(
    `${JSON.stringify({ id: "prompt", type: "prompt", message: "Inspect peers." })}\n`,
  );
  const response = await bounded(
    events.matching(({ type, id }) => type === "response" && id === "prompt"),
    `${mode} prompt response`,
    4000,
  );
  expect(response.success).toBe(true);
  await bounded(
    events.matching(({ type }) => type === "agent_end"),
    `${mode} agent end`,
    4000,
  );
  child.stdin.end();
  await expect(bounded(started.exited, `${mode} Pi EOF exit`, 3000)).resolves.toStrictEqual({
    code: 0,
    signal: null,
  });
  const contents = await readFile(snapshot, "utf8");
  const [first] = contents.split("\n");
  assert(first !== undefined);
  const systemMessages = decodeSnapshot(first).messages.filter(isSystem);
  const declarations = systemMessages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
  return { systemMessages, declarations, events: events.items };
}

function requireMode(result: PromiseSettledResult<Awaited<ReturnType<typeof runPi>>>) {
  if (result.status === "rejected") {
    throw new Error("Pi did not finish its offline scenario", { cause: result.reason });
  }
  return result.value;
}

function expectDirectMutators(result: Awaited<ReturnType<typeof runPi>>) {
  const declared = new Map(result.declarations.map(({ name, description }) => [name, description]));
  expect(declared.get("peers_send")).toContain(directOnly);
  expect(declared.get("peers_take")).toContain(directOnly);
  const prompt = result.systemMessages
    .flatMap(({ content, sections }) => [content, ...Object.values(sections ?? {})])
    .join("\n");
  expect(prompt).toContain(waitGuideline);
  return declared;
}

describe("Pi RPC Codemode loadout", () => {
  test("declares Peers tools according to mode and runs list through the built-in script sandbox", async () => {
    const box = await sandbox();
    onTestFinished(async () => {
      await box.close();
      await expect(lstat(box.root)).rejects.toMatchObject({ code: "ENOENT" });
    });
    const children = trackChildren(box);
    const fixture = join(box.root, "fixture.ts");
    await writeFile(fixture, builtinFixture);
    const [onlyResult, onResult] = await Promise.allSettled([
      runPi(box, children, fixture, "only", [
        [
          {
            name: "codemode",
            arguments: {
              code: 'return { api: await api("peers"), list: await tools.peers_list({}) };',
            },
          },
        ],
      ]),
      runPi(box, children, fixture, "on", [[]]),
    ]);
    const only = requireMode(onlyResult);
    const on = requireMode(onResult);
    expect([...expectDirectMutators(only).keys()].toSorted()).toStrictEqual([
      "codemode",
      "peers_send",
      "peers_take",
    ]);
    const section = only.systemMessages.map(({ sections }) => sections?.codemode).join("\n");
    expect(section).toContain("- peers: Discover and message other live Pi sessions.");
    expect(section).toContain("### `peers_list`");
    expect(section).not.toContain("### `peers_send`");
    expect(section).not.toContain("### `peers_take`");
    const ended = only.events.filter(({ type }) => type === "tool_execution_end");
    expect(ended.map(({ toolName }) => toolName)).toStrictEqual(["peers_list", "codemode"]);
    const [nested, outer] = ended;
    assert(nested !== undefined);
    assert(outer !== undefined);
    assert(outer.toolCallId !== undefined);
    assert(outer.result !== undefined);
    expect(nested).toMatchObject({ isError: false, parentToolCallId: outer.toolCallId });
    expect(outer.isError).toBe(false);
    const text = outer.result.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    expect(text).toMatch(/^Script completed\n/u);
    const [, json] = text.split("\nOutput:\n");
    assert(json !== undefined);
    const returned = decodeReturned(json);
    expect(returned.api).toContain("peers_list");
    expect(returned.list).toStrictEqual(nested.result?.structuredContent);
    const validHandle: unknown = expect.stringMatching(/^s-[0-9a-f]{4}$/u);
    expect(returned.list).toStrictEqual({
      ok: true,
      peers: [
        {
          machine: "alpha",
          label: "Pi",
          self: true,
          restarted: false,
          handle: validHandle,
        },
        {
          machine: "beta",
          label: "Builder",
          self: false,
          restarted: false,
          handle: validHandle,
        },
      ],
    });
    const schema = toolSession().tools.get("peers_list")?.outputSchema;
    assert(schema);
    expect(Check(schema, returned.list)).toBe(true);
    const onDeclarations = expectDirectMutators(on);
    expect([...onDeclarations.keys()].toSorted()).toStrictEqual([
      "codemode",
      "peers_list",
      "peers_send",
      "peers_take",
    ]);
    expect(onDeclarations.get("peers_list")).toContain("Codemode:");
  });
});
