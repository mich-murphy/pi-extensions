import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { withCheckedWorkspace } from "./native-workspace.native";
import { withStderr } from "./support/diagnostics";
import { runPi, writeClaudeStub } from "./support/process.native";
import { withOfflineSession } from "./support/session";

const extension = fileURLToPath(new URL("../index.ts", import.meta.url));
const all = ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-6", "claude-sonnet-5-6"];
const listModule = new URL(
  "./cli/list-models.js",
  import.meta.resolve("@earendil-works/pi-coding-agent"),
);

function claudeIds(output: string) {
  return output
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .filter(([provider]) => provider === "claude")
    .map(([, id]) => id);
}

describe("Pi's installed model list", () => {
  test("lists only Haiku through the CLI and all Claude IDs for provider and label searches without starting Claude", async () => {
    await withCheckedWorkspace(async (ws) => {
      const { executable, log } = await writeClaudeStub(ws, { version: "2.1.200 (Claude Code)" });
      const { code, signal, stdout, stderr } = await runPi(
        ws,
        [
          "-e",
          extension,
          "--offline",
          "--no-mcp",
          "--no-skills",
          "--no-context-files",
          "--no-prompt-templates",
          "--no-themes",
          "--list-models",
          "haiku",
        ],
        { env: { PI_CLAUDE_PATH: executable } },
      );
      expect({ code, signal, stderr }).toStrictEqual({ code: 0, signal: null, stderr: "" });
      expect(claudeIds(stdout)).toStrictEqual(["claude-haiku-5-5"]);
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });

      process.env.PI_CLAUDE_PATH = executable;
      const { listModels } = z
        .object({
          listModels: z.custom<(runtime: ModelRuntime, pattern: string) => Promise<void>>(
            (value) => typeof value === "function",
          ),
        })
        .parse(await import(listModule.href));
      await withOfflineSession(
        ws,
        {
          streamSimple: () => {
            throw new Error("listing models must not start a turn");
          },
        },
        async (session) =>
          withStderr(async (writes) => {
            const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
            try {
              for (const search of ["claude", "Agent SDK"]) {
                await listModels(session.modelRuntime, search);
                expect(claudeIds(printed.mock.calls.flat().join("\n"))).toStrictEqual(all);
                expect(writes).toStrictEqual([]);
                printed.mockClear();
              }
            } finally {
              printed.mockRestore();
            }
          }),
      );
      await expect(access(log)).rejects.toMatchObject({ code: "ENOENT" });
    });
  }, 22_000);
});
