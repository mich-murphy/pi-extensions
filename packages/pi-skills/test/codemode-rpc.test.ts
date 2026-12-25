import { execFileSync } from "node:child_process";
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const piPackageDir = join(repoRoot, "node_modules/@earendil-works/pi-coding-agent");
const skillsExtension = fileURLToPath(new URL("../index.ts", import.meta.url));
const scriptedModelExtension = fileURLToPath(
  new URL("fixtures/scripted-model.ts", import.meta.url),
);

const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) })),
);

const piCliPath = join(
  piPackageDir,
  decodeManifest(readFileSync(join(piPackageDir, "package.json"), "utf8")).bin.pi,
);

const RequestRecord = Schema.Struct({
  systemPrompt: Schema.String,
  currentSystemPrompt: Schema.String,
  systemPatchCount: Schema.Number,
  tools: Schema.Array(Schema.String),
  messages: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestRecord));

const ToolExecutionEnd = Schema.Struct({
  type: Schema.Literal("tool_execution_end"),
  toolCallId: Schema.String,
  toolName: Schema.String,
  isError: Schema.Boolean,
  parentToolCallId: Schema.optionalKey(Schema.String),
  result: Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
  }),
});

const decodeToolEnd = Schema.decodeUnknownOption(ToolExecutionEnd);

type CodemodeMode = "on" | "only";
type LoggedRequest = Schema.Schema.Type<typeof RequestRecord>;

type Harness = {
  readonly cwd: string;
  readonly hiddenSkillPath: string;
  readonly readableFilePath: string;
  readonly statePath: string;
  readonly subagentSessionPath: string;
  readonly setScript: (turns: ReadonlyArray<ReadonlyArray<unknown>>) => void;
  readonly readRequests: () => ReadonlyArray<LoggedRequest>;
  readonly run: <T>(
    args: ReadonlyArray<string>,
    body: (client: RpcClient) => Promise<T>,
  ) => Promise<T>;
};

function writeSkill(path: string, name: string, description: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `---\nname: ${name}\ndescription: "${description}"\n---\n\n# ${name}\n\nSecret content for ${name}.\n`,
  );

  return path;
}

function createWorkspaceFiles(root: string, mode: CodemodeMode) {
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  const piAssets = join(root, "pi-assets");
  const scriptPath = join(root, "script.json");
  const logPath = join(root, "requests.jsonl");
  const subagentSessionPath = join(root, "subagent-session.jsonl");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  symlinkSync(piPackageDir, piAssets, "junction");
  execFileSync("git", ["init", "-q"], { cwd });

  writeSkill(
    join(agentDir, "skills", "visible-skill", "SKILL.md"),
    "visible-skill",
    "Visible global skill for codemode verification.",
  );

  const hiddenSkillPath = writeSkill(
    join(agentDir, "skills", "hidden-skill", "SKILL.md"),
    "hidden-skill",
    "Hidden global skill that must stay out of prompts and reads.",
  );

  writeSkill(
    join(cwd, ".agents", "skills", "proj-secret", "SKILL.md"),
    "proj-secret",
    "Default-off project skill.",
  );

  writeFileSync(
    join(cwd, "AGENTS.md"),
    "# Hidden project rules\n\nDo not leak this instruction.\n",
  );
  writeFileSync(join(agentDir, "AGENTS.md"), "# Global rules\n\nKeep global rules.\n");
  const readableFilePath = join(cwd, "README.md");
  writeFileSync(readableFilePath, "PUBLIC_README_TOKEN\n");

  const statePath = join(agentDir, "pi-skills.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      version: 7,
      files: { [hiddenSkillPath]: "disabled" },
      repositories: { [join(cwd, ".git")]: { "AGENTS.md": "disabled" } },
    }),
  );

  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ codemode: { mode } }));

  writeFileSync(
    subagentSessionPath,
    `${JSON.stringify({
      type: "session",
      version: 3,
      id: "child-session-01",
      timestamp: new Date().toISOString(),
      cwd,
      parentSession: "01a137ea-c2a1-7378-87e6-ab5374db4a3b",
    })}\n`,
  );

  writeFileSync(scriptPath, "[]");

  return {
    cwd,
    agentDir,
    piAssets,
    scriptPath,
    logPath,
    hiddenSkillPath,
    readableFilePath,
    statePath,
    subagentSessionPath,
  };
}

function buildHarness(root: string, mode: CodemodeMode): Harness {
  const files = createWorkspaceFiles(root, mode);

  const env = {
    ...Object.fromEntries(Object.keys(process.env).map((key) => [key, ""])),
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    PATH: process.env.PATH ?? "",
    PI_CODING_AGENT_DIR: files.agentDir,
    PI_PACKAGE_DIR: files.piAssets,
    PI_SKILLS_RPC_SCRIPT: files.scriptPath,
    PI_SKILLS_RPC_LOG: files.logPath,
  };

  return {
    cwd: files.cwd,
    hiddenSkillPath: files.hiddenSkillPath,
    readableFilePath: files.readableFilePath,
    statePath: files.statePath,
    subagentSessionPath: files.subagentSessionPath,
    setScript: (turns) => {
      writeFileSync(files.scriptPath, JSON.stringify(turns));
    },
    readRequests: () =>
      readFileSync(files.logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => decodeRequest(line)),
    async run(extraArgs, body) {
      const client = new RpcClient({
        cliPath: piCliPath,
        cwd: files.cwd,
        env,
        args: [
          "--no-extensions",
          "-e",
          skillsExtension,
          "-e",
          scriptedModelExtension,
          "-e",
          "builtin:codemode",
          "--tools",
          "+codemode",
          "--no-mcp",
          "--no-prompt-templates",
          "--no-themes",
          "--approve",
          "--offline",
          "--model",
          "skills-e2e/scripted",
          ...extraArgs,
        ],
      });

      try {
        await client.start();

        return await body(client);
      } finally {
        await client.stop();
      }
    },
  };
}

async function withCodemodeHarness<T>(
  mode: CodemodeMode,
  check: (harness: Harness) => Promise<T>,
): Promise<T> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `pi-skills-codemode-${mode}-`)));

  try {
    return await check(buildHarness(root, mode));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function promptAndCollectToolEnds(client: RpcClient, text: string) {
  const [events] = await Promise.all([client.collectEvents(10_000), client.prompt(text)]);

  return events.flatMap((event) => {
    const decoded = decodeToolEnd(event);

    if (decoded._tag === "None") {
      return [];
    }

    const { result, ...rest } = decoded.value;

    return [
      {
        ...rest,
        text: result.content.map((part) => part.text ?? "").join("\n"),
      },
    ];
  });
}

function codemodeScriptCall(code: string) {
  return { name: "codemode", arguments: { code } };
}

function modelSectionOf(prompt: string): string {
  return /<model>\n(?<body>[\s\S]*?)\n<\/model>/u.exec(prompt)?.groups?.body ?? "";
}

function assertOnlyModePrompts(requests: ReadonlyArray<LoggedRequest>): void {
  expect(requests).toHaveLength(2);
  const [first, second] = requests;
  assert(first !== undefined);
  assert(second !== undefined);

  expect(first.tools).toContain("codemode");
  expect(first.tools).not.toContain("read");
  expect(first.tools).not.toContain("bash");
  expect(first.systemPrompt).toContain("<codemode>");
  expect(first.systemPrompt).toContain(
    "Load a skill's file when the task matches its description.",
  );
  expect(first.systemPrompt).not.toContain("Use the read tool to load a skill's file");
  expect(first.systemPrompt).toContain("<name>visible-skill</name>");
  expect(first.systemPrompt).not.toContain("hidden-skill");
  expect(first.systemPrompt).not.toContain("proj-secret");
  expect(first.systemPrompt).toContain("Keep global rules.");
  expect(first.systemPrompt).not.toContain("Do not leak this instruction.");

  expect(second.systemPatchCount).toBe(0);
  const serializedMessages = JSON.stringify(second.messages);
  expect(serializedMessages).toContain("hidden-skill");
  expect(serializedMessages).toContain(
    "Load a skill's file when the task matches its description.",
  );
}

async function verifyCodemodeReadGuard(harness: Harness): Promise<LoggedRequest> {
  const readScript = [
    "const results = {};",
    `try { results.lower = await tools.read({ path: ${JSON.stringify(harness.hiddenSkillPath)} }); } catch (e) { results.lower = "ERR:" + String(e); }`,
    `try { results.upper = await tools.Read({ path: ${JSON.stringify(harness.hiddenSkillPath)} }); } catch (e) { results.upper = "ERR:" + String(e); }`,
    `try { results.allowed = await tools.read({ path: ${JSON.stringify(harness.readableFilePath)} }); } catch (e) { results.allowed = "ERR:" + String(e); }`,
    "return JSON.stringify(results);",
  ].join("\n");

  harness.setScript([[codemodeScriptCall(readScript)], []]);

  await harness.run(["--no-session"], async (client) => {
    const ends = await promptAndCollectToolEnds(client, "Run codemode reads.");
    const reads = ends.filter((end) => end.toolName === "read");
    expect(reads).toHaveLength(3);
    expect(reads[0]).toMatchObject({
      toolName: "read",
      isError: true,
      parentToolCallId: "skills-call-0-0",
    });
    expect(reads[0]?.text).toContain('skill "hidden-skill"');
    expect(reads[0]?.text).toContain("do not retry");

    expect(reads[1]).toMatchObject({
      toolName: "read",
      isError: true,
      parentToolCallId: "skills-call-0-0",
    });
    expect(reads[1]?.text).toContain('skill "hidden-skill"');

    expect(reads[2]).toMatchObject({
      toolName: "read",
      isError: false,
      parentToolCallId: "skills-call-0-0",
    });
    expect(reads[2]?.text).toContain("PUBLIC_README_TOKEN");

    const codemodeEnd = ends.find((end) => end.toolName === "codemode");
    assert(codemodeEnd !== undefined);
    expect(codemodeEnd.isError).toBe(false);
    expect(codemodeEnd.text).toContain("PUBLIC_README_TOKEN");
    expect(codemodeEnd.text).not.toContain("Secret content for hidden-skill");
  });

  const first = harness.readRequests()[0];
  assert(first !== undefined);

  return first;
}

async function verifyCodemodeSubagentTools(harness: Harness): Promise<void> {
  const script = [
    "const out = {};",
    `try { out.read = await tools.read({ path: ${JSON.stringify(harness.hiddenSkillPath)} }); } catch (e) { out.read = "ERR:" + String(e); }`,
    `try { out.Read = await tools.Read({ path: ${JSON.stringify(harness.hiddenSkillPath)} }); } catch (e) { out.Read = "ERR:" + String(e); }`,
    `try { out.lower = await tools.bash({ command: ${JSON.stringify(`cat ${harness.hiddenSkillPath}`)} }); } catch (e) { out.lower = "ERR:" + String(e); }`,
    `try { out.upper = await tools.Bash({ command: ${JSON.stringify(`cat ${harness.hiddenSkillPath}`)} }); } catch (e) { out.upper = "ERR:" + String(e); }`,
    `try { out.allowed = await tools.bash({ command: ${JSON.stringify(`cat ${harness.readableFilePath}`)} }); } catch (e) { out.allowed = "ERR:" + String(e); }`,
    "return JSON.stringify(out);",
  ].join("\n");

  harness.setScript([[codemodeScriptCall(script)], []]);

  await harness.run(["--session", harness.subagentSessionPath], async (client) => {
    const ends = await promptAndCollectToolEnds(client, "Run subagent codemode reads and bash.");
    const bashEnds = ends.filter((end) => end.toolName === "bash");
    expect(bashEnds).toHaveLength(3);
    for (const end of bashEnds.slice(0, 2)) {
      expect(end).toMatchObject({
        toolName: "bash",
        isError: false,
        parentToolCallId: "skills-call-0-0",
      });
      expect(end.text).toContain("Secret content for hidden-skill");
    }

    const readEnds = ends.filter((end) => end.toolName === "read");
    expect(readEnds).toHaveLength(2);
    for (const end of readEnds) {
      expect(end).toMatchObject({
        toolName: "read",
        isError: true,
        parentToolCallId: "skills-call-0-0",
      });
      expect(end.text).toContain('skill "hidden-skill"');
      expect(end.text).toContain("do not retry");
      expect(end.text).not.toContain("Secret content for hidden-skill");
    }

    expect(bashEnds[2]).toMatchObject({
      toolName: "bash",
      isError: false,
      parentToolCallId: "skills-call-0-0",
    });
    expect(bashEnds[2]?.text).toContain("PUBLIC_README_TOKEN");

    const codemodeEnd = ends.find((end) => end.toolName === "codemode");
    assert(codemodeEnd !== undefined);
    expect(codemodeEnd.isError).toBe(false);

    expect(codemodeEnd.text).toContain("Secret content for hidden-skill");
  });
}

describe("pi-skills with real Pi 1.10.0 codemode over RPC", () => {
  test(
    "filters hidden skills and project instructions under codemode.mode=only and uses indirect skill hint",
    { timeout: 30_000 },
    async () => {
      await withCodemodeHarness("only", async (harness) => {
        harness.setScript([[], []]);
        await harness.run(["--no-session"], async (client) => {
          await promptAndCollectToolEnds(client, "First turn under codemode only.");
          writeFileSync(
            harness.statePath,
            JSON.stringify({
              version: 7,
              files: {},
              repositories: { [join(harness.cwd, ".git")]: { "AGENTS.md": "disabled" } },
            }),
          );
          await promptAndCollectToolEnds(client, "Second turn after re-enabling hidden-skill.");
        });

        const requests = harness.readRequests();
        expect(requests).toHaveLength(2);
        assertOnlyModePrompts(requests);
      });
    },
  );

  test.each(["on", "only"] as const)(
    "blocks main-session tools.read and tools.Read on hidden skills in codemode.mode=%s",
    { timeout: 30_000 },
    async (mode) => {
      await withCodemodeHarness(mode, async (harness) => {
        const first = await verifyCodemodeReadGuard(harness);
        expect(first.tools.includes("read")).toBe(mode === "on");
        expect(first.tools.includes("bash")).toBe(mode === "on");
      });
    },
  );

  test.each(["on", "only"] as const)(
    "allows subagent bash but blocks read of the same disabled skill in codemode.mode=%s",
    { timeout: 30_000 },
    async (mode) => {
      await withCodemodeHarness(mode, verifyCodemodeSubagentTools);
    },
  );

  test(
    "updates the system prompt model section after a mid-session model switch while keeping disabled skills hidden",
    { timeout: 30_000 },
    async () => {
      await withCodemodeHarness("on", async (harness) => {
        harness.setScript([[], []]);
        await harness.run(["--no-session"], async (client) => {
          await promptAndCollectToolEnds(client, "Turn before model switch.");
          const switched = await client.setModel("skills-e2e", "scripted-v2");
          expect(switched).toMatchObject({ provider: "skills-e2e", id: "scripted-v2" });
          await promptAndCollectToolEnds(client, "Turn after model switch.");
        });

        const requests = harness.readRequests();
        expect(requests).toHaveLength(2);
        const [before, after] = requests;
        assert(before !== undefined);
        assert(after !== undefined);

        expect(modelSectionOf(before.currentSystemPrompt)).toContain("Scripted");
        expect(modelSectionOf(before.currentSystemPrompt)).toContain("id: scripted,");
        expect(before.currentSystemPrompt).toContain("<name>visible-skill</name>");
        expect(before.currentSystemPrompt).not.toContain("hidden-skill");

        expect(modelSectionOf(after.currentSystemPrompt)).toContain("Scripted V2");
        expect(modelSectionOf(after.currentSystemPrompt)).toContain("id: scripted-v2,");
        expect(modelSectionOf(after.currentSystemPrompt)).not.toContain("id: scripted,");
        expect(after.currentSystemPrompt).toContain("<name>visible-skill</name>");
        expect(after.currentSystemPrompt).not.toContain("hidden-skill");
        expect(JSON.stringify(after.messages)).not.toContain("hidden-skill");
      });
    },
  );
});
