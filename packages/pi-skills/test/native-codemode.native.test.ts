import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { mainCheckout, workspace, writeFile, writeSkill } from "./support/files.ts";
import type { Workspace } from "./support/files.ts";
import { scriptedRpc } from "./support/rpc.native.ts";
import type { ScriptedRpc, WireRequest, WireRow } from "./support/rpc.native.ts";
import type { ScriptedStep } from "./support/scripted-provider.ts";

const refusal =
  '/skills blocked access to skill "hidden-skill". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.';
const secret = "Secret content for hidden-skill";
const secretFile =
  '---\nname: "hidden-skill"\ndescription: "Fixture for hidden-skill"\ndisable-model-invocation: false\n---\nSecret content for hidden-skill\n';
const publicReadme = "PUBLIC_README_TOKEN";
const indirect = "Load a skill's file when the task matches its description.";

function project(w: Workspace) {
  const git = mainCheckout(w.cwd);
  const hidden = writeSkill(join(w.agentDir, "skills/hidden-skill/SKILL.md"), {
    body: `${secret}\n`,
  });
  writeSkill(join(w.agentDir, "skills/visible-skill/SKILL.md"));
  writeSkill(join(w.cwd, ".agents/skills/proj-secret/SKILL.md"));
  writeFile(join(w.agentDir, "AGENTS.md"), "Keep global rules.\n");
  writeFile(join(w.cwd, "AGENTS.md"), "Do not leak this instruction.\n");
  writeFile(join(w.cwd, "README.md"), `${publicReadme}\n`);
  const save = (hiddenOff: boolean) =>
    writeFile(
      join(w.agentDir, "pi-skills.json"),
      JSON.stringify({
        version: 7,
        files: hiddenOff ? { [hidden.filePath]: "disabled" } : {},
        repositories: { [git]: { "AGENTS.md": "disabled" } },
      }),
    );
  save(true);
  return { hidden, save };
}

function sessionFile(w: Workspace, name: string, parentSession?: string | null): string {
  return writeFile(
    join(w.root, `${name}.jsonl`),
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: randomUUID(),
      timestamp: "2000-01-01T00:00:00.000Z",
      cwd: w.cwd,
      parentSession,
    })}\n`,
  );
}

function codemodeCalls(path: string, shell: boolean): ScriptedStep {
  const input = JSON.stringify({ path });
  const quotedPath = path.replaceAll("'", String.raw`'''`);
  const command = JSON.stringify({ command: `cat '${quotedPath}'` });
  const code = [
    `try { text(await tools.read(${input})); } catch (error) { text(error.message); }`,
    `try { text(await tools.Read(${input})); } catch (error) { text(error.message); }`,
    ...(shell
      ? [
          `text((await tools.bash(${command})).output);`,
          `text((await tools.Bash(${command})).output);`,
          'text((await tools.bash({ command: "cat README.md" })).output);',
        ]
      : ['text(await tools.read({ path: "README.md" }));']),
  ].join("\n");
  return [{ name: "codemode", arguments: { code } }];
}

const decodeContents = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  }),
);

function resultText(event: WireRow | undefined) {
  return decodeContents(event?.result).content;
}

function system(request: WireRequest | undefined): string {
  return getCurrentSystemPrompt(request?.messages ?? []);
}

function done(events: ReadonlyArray<WireRow>) {
  return events.filter(({ type }) => type === "tool_execution_end");
}

function patchRows(request: WireRequest | undefined) {
  return (request?.messages ?? []).slice(1).filter(({ role }) => role === "system");
}

async function switchTo(
  rpc: ScriptedRpc,
  path: string,
  w: Workspace,
  script: ReadonlyArray<ScriptedStep>,
) {
  writeFile(join(w.root, "rpc-script.json"), JSON.stringify(script));
  const ack = await rpc.request({ type: "switch_session", sessionPath: path });
  expect(ack.data).toStrictEqual({ cancelled: false });
  const state = await rpc.request({ type: "get_state" });
  expect(state.data).toMatchObject({ sessionFile: path });
}

function expectCalls(
  events: ReadonlyArray<WireRow>,
  expected: ReadonlyArray<[string, boolean, string]>,
) {
  const endings = done(events);
  const outer = endings.at(-1);
  expect(outer).toMatchObject({ toolName: "codemode", isError: false });
  expect(typeof outer?.toolCallId).toBe("string");
  expect(outer?.parentToolCallId).toBeUndefined();
  const children = endings.slice(0, -1);
  expect(
    children.map(({ toolName, isError, parentToolCallId }) => [
      toolName,
      isError,
      parentToolCallId,
    ]),
  ).toStrictEqual(expected.map(([name, isError]) => [name, isError, outer?.toolCallId]));
  expect(children.map((event) => resultText(event))).toStrictEqual(
    expected.map((row) => [{ type: "text", text: row[2] }]),
  );
  return JSON.stringify(resultText(outer));
}

const rpcWaitMs = 5000;
const maxRpcWaits = 14;
const rpcTestOptions = { timeout: (maxRpcWaits + 1) * rpcWaitMs };

describe("Pi codemode with saved skills choices", () => {
  test("resumes a session whose saved parent is null", rpcTestOptions, async () => {
    using w = workspace();
    const { hidden } = project(w);
    await using rpc = await scriptedRpc(w, {
      timeout: rpcWaitMs,
      sessionFile: sessionFile(w, "damaged", null),
      script: [codemodeCalls(hidden.filePath, false)],
    });
    const events = await rpc.prompt("Check reads in the resumed session.");
    expect(rpc.events.filter(({ type }) => type === "extension_error")).toStrictEqual([]);
    expect(system(rpc.requests()[0])).toContain("<name>visible-skill</name>");
    expect(system(rpc.requests()[0])).not.toContain("<name>hidden-skill</name>");
    expectCalls(events, [
      ["read", true, refusal],
      ["read", true, refusal],
      ["read", false, `${publicReadme}\n`],
    ]);
  });

  test(
    "only mode patches the listing, guards main reads and leaves child Bash alone",
    rpcTestOptions,
    async () => {
      using w = workspace();
      const { hidden, save } = project(w);
      await using rpc = await scriptedRpc(w, {
        timeout: rpcWaitMs,
        codemode: "only",
        sessionFile: sessionFile(w, "live-listing"),
      });
      await rpc.prompt("First question.");
      save(false);
      await rpc.prompt("Second question.");
      const requests = rpc.requests();
      expect(requests).toHaveLength(2);
      const first = requests[0];
      const firstSystem = system(first);
      expect(first?.tools).toStrictEqual(["codemode"]);
      for (const fragment of [
        "<codemode>",
        "<name>visible-skill</name>",
        "Keep global rules.",
        indirect,
      ]) {
        expect(firstSystem).toContain(fragment);
      }
      expect(firstSystem).not.toMatch(
        /Use the read tool to load a skill's file|hidden-skill|proj-secret|Do not leak this instruction\./u,
      );
      const expectedListing = [
        "<skills>",
        "The following skills provide specialized instructions for specific tasks.",
        indirect,
        "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
        "",
        "<available_skills>",
        "  <skill>",
        "    <name>hidden-skill</name>",
        "    <description>Fixture for hidden-skill</description>",
        `    <location>${hidden.filePath}</location>`,
        "  </skill>",
        "  <skill>",
        "    <name>visible-skill</name>",
        "    <description>Fixture for visible-skill</description>",
        `    <location>${join(w.agentDir, "skills/visible-skill/SKILL.md")}</location>`,
        "  </skill>",
        "</available_skills>",
        "</skills>",
      ].join("\n");
      expect(patchRows(requests[1]).map(({ sections }) => sections)).toStrictEqual([
        { skills: expectedListing },
      ]);
      expect(requests[1]?.messages.slice(0, first?.messages.length)).toStrictEqual(first?.messages);
      expect(requests[1]?.messages.slice(first?.messages.length)).toMatchObject([
        { role: "assistant" },
        { role: "system" },
        { role: "user", content: [{ type: "text", text: "Second question." }] },
      ]);
      expect(system(requests[1])).toContain(expectedListing);
      expect(system(requests[1])).not.toMatch(
        /Use the read tool to load a skill's file|proj-secret|Do not leak this instruction\./u,
      );

      save(true);
      await switchTo(rpc, sessionFile(w, "main"), w, [codemodeCalls(hidden.filePath, false)]);
      await checkMain(rpc, 2, ["codemode"]);
      await switchTo(rpc, sessionFile(w, "child", "offline-parent"), w, [
        codemodeCalls(hidden.filePath, true),
      ]);
      await checkChild(rpc);
    },
  );

  test(
    "on mode switches model in a clean transcript, guards main reads and leaves child Bash alone",
    rpcTestOptions,
    async () => {
      using w = workspace();
      const { hidden } = project(w);
      await using rpc = await scriptedRpc(w, {
        timeout: rpcWaitMs,
        codemode: "on",
        sessionFile: sessionFile(w, "model"),
      });
      await rpc.prompt("Before model switch.");
      const ack = await rpc.request({
        type: "set_model",
        provider: "skills-e2e",
        modelId: "scripted-v2",
      });
      expect(ack.data).toMatchObject({ provider: "skills-e2e", id: "scripted-v2" });
      await rpc.prompt("After model switch.");
      const requests = rpc.requests();
      expect(requests.map(({ model }) => model)).toStrictEqual([
        { provider: "skills-e2e", id: "scripted", name: "Scripted" },
        { provider: "skills-e2e", id: "scripted-v2", name: "Scripted V2" },
      ]);
      const before = system(requests[0]);
      const after = system(requests[1]);
      expect(/<model>[\s\S]*?<\/model>/u.exec(before)?.[0]).toMatch(/Scripted.*id: scripted,/su);
      expect(/<model>[\s\S]*?<\/model>/u.exec(after)?.[0]).toMatch(
        /Scripted V2.*id: scripted-v2,/su,
      );
      expect(after).not.toContain("id: scripted,");
      expect(before).toContain("<name>visible-skill</name>");
      expect(after).toContain("<name>visible-skill</name>");
      expect(JSON.stringify(requests)).not.toContain("hidden-skill");

      await switchTo(rpc, sessionFile(w, "main"), w, [codemodeCalls(hidden.filePath, false)]);
      await checkMain(rpc, 2, ["read", "bash", "codemode"]);
      await switchTo(rpc, sessionFile(w, "child", "offline-parent"), w, [
        codemodeCalls(hidden.filePath, true),
      ]);
      await checkChild(rpc);
    },
  );
});

async function checkMain(rpc: ScriptedRpc, requestIndex: number, tools: ReadonlyArray<string>) {
  const events = await rpc.prompt("Check reads in the main session.");
  const request = rpc.requests().at(requestIndex);
  expect(
    request?.tools.filter((name) => ["read", "bash", "codemode"].includes(name)),
  ).toStrictEqual(tools);
  expect(request?.messages.map(({ role }) => role)).toStrictEqual(["system", "user"]);
  const text = expectCalls(events, [
    ["read", true, refusal],
    ["read", true, refusal],
    ["read", false, `${publicReadme}\n`],
  ]);
  expect(text).toContain(publicReadme);
  expect(text).not.toContain(secret);
}

async function checkChild(rpc: ScriptedRpc) {
  const events = await rpc.prompt("Check reads and shell commands in the child session.");
  const text = expectCalls(events, [
    ["read", true, refusal],
    ["read", true, refusal],
    ["bash", false, secretFile],
    ["bash", false, secretFile],
    ["bash", false, `${publicReadme}\n`],
  ]);
  expect(text).toContain(publicReadme);
  expect(text).toContain(secret);
}
