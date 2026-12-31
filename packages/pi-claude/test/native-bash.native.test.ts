import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assert, describe, expect, test } from "vitest";
import { z } from "zod";
import { withCheckedWorkspace } from "./native-workspace.native";
import { readDiagnosticRows } from "./support/diagnostics";
import { runPi, writeClaudeStub } from "./support/process.native";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const provider = fileURLToPath(new URL("../../../test-support/scripted-model.ts", import.meta.url));

const styled = String.raw`const esc = "\x1b"; process.stdout.write((esc+"[31mFAIL"+esc+"[0m "+esc+"]8;;https://example.com"+esc+"\\link"+esc+"]8;;"+esc+"\\ ok\n").repeat(120))`;
const binary = "process.stdout.write(Buffer.alloc(6000,0)); process.exitCode = 3";

function bash(source: string) {
  return `await tools.bash(${JSON.stringify({ command: `exec node -e '${source}'`, timeout: 3 })})`;
}

const code = [
  `const styled = ${bash(styled)};`,
  `const binary = ${bash(binary)};`,
  `return {
    styled: {
      exitCode: styled.exit_code, length: styled.output.length,
      hasFail: styled.output.includes("FAIL"), quarantined: styled.output.includes("quarantined")
    },
    binary: {
      exitCode: binary.exit_code, seconds: binary.wall_time_seconds,
      quarantined: binary.output.includes("Binary-like bash output quarantined by pi-claude"),
      exitNotice: binary.output.includes("exit code 3"), rawNul: binary.output.includes("\\0")
    }
  };`,
].join("\n");

const toolResult = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  isError: z.boolean(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
});

const snapshot = z.object({
  tools: z.array(z.string()),
  messages: z.array(z.looseObject({ role: z.string() })),
});

describe("Pi codemode's real Bash transport", () => {
  test("keeps structured exit data for long ANSI text and quarantined binary output", async () => {
    await withCheckedWorkspace(async (ws) => {
      const { executable, log } = await writeClaudeStub(ws, { version: "2.1.200 (Claude Code)" });
      const script = join(ws.cwd, "script.json");
      const transcript = join(ws.cwd, "transcript.jsonl");
      const scriptedExtension = join(ws.cwd, "scripted-bash.ts");
      await Promise.all([
        writeFile(
          scriptedExtension,
          `import { registerScriptedProvider } from ${JSON.stringify(provider)};
export default (pi) => registerScriptedProvider(pi, {
  provider: "scripted-bash", api: "scripted-bash",
  scriptEnv: "PI_NATIVE_BASH_SCRIPT", snapshotEnv: "PI_NATIVE_BASH_SNAPSHOT",
});
`,
        ),
        writeFile(script, JSON.stringify([[{ name: "codemode", arguments: { code } }], []])),
        writeFile(
          join(ws.agentDir, "settings.json"),
          JSON.stringify({
            codemode: { mode: "only" },
            retry: { enabled: false },
            cacheWarming: "off",
          }),
        ),
      ]);
      const {
        code: exitCode,
        signal,
        stderr,
      } = await runPi(
        ws,
        [
          "-e",
          extension,
          "-e",
          scriptedExtension,
          "-e",
          "builtin:codemode",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-themes",
          "--offline",
          "--no-session",
          "--tools",
          "bash,codemode",
          "--model",
          "scripted-bash/scripted",
          "-p",
          "Run the local Bash fixture.",
        ],
        {
          env: {
            PI_CLAUDE_PATH: executable,
            PI_NATIVE_BASH_SCRIPT: script,
            PI_NATIVE_BASH_SNAPSHOT: transcript,
          },
        },
      );
      expect({ exitCode, signal, stderr }).toStrictEqual({ exitCode: 0, signal: null, stderr: "" });
      const snapshots = z
        .array(snapshot)
        .length(2)
        .parse(await readDiagnosticRows(transcript));
      expect(snapshots.map(({ tools }) => tools)).toStrictEqual([["codemode"], ["codemode"]]);
      const results = z
        .array(toolResult)
        .length(1)
        .parse(snapshots[1]?.messages.filter(({ role }) => role === "toolResult"));
      const [result] = results;
      assert(result);
      expect(result).toMatchObject({
        toolName: "codemode",
        toolCallId: "call-0-0",
        isError: false,
      });
      expect(result.content).toHaveLength(2);
      const output = result.content[1]?.text;
      assert(output !== undefined);
      const data = z
        .object({
          styled: z.object({
            exitCode: z.number(),
            length: z.number(),
            hasFail: z.boolean(),
            quarantined: z.boolean(),
          }),
          binary: z.object({
            exitCode: z.number(),
            seconds: z.number(),
            quarantined: z.boolean(),
            exitNotice: z.boolean(),
            rawNul: z.boolean(),
          }),
        })
        .parse(JSON.parse(output));
      expect(data).toMatchObject({
        styled: { exitCode: 0, hasFail: true, quarantined: false },
        binary: { exitCode: 3, quarantined: true, exitNotice: true, rawNul: false },
      });
      expect(data.styled.length).toBeGreaterThan(4096);
      expect(data.binary.seconds).toBeGreaterThanOrEqual(0);
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }, 22_000);
});
