import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { formatModelStatus, models } from "../models";
import { modelFixture } from "./fixtures";

const execFileAsync = promisify(execFile);
const repository = fileURLToPath(new URL("../../..", import.meta.url));
const piPackage = join(repository, "node_modules/@earendil-works/pi-coding-agent");
const extensionPath = fileURLToPath(new URL("../index.ts", import.meta.url));

const decodePackageBin = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ bin: Schema.Struct({ pi: Schema.String }) })),
);

const piCliPath = join(
  piPackage,
  decodePackageBin(readFileSync(join(piPackage, "package.json"), "utf8")).bin.pi,
);

const basePiArgs = [
  "--no-extensions",
  "-e",
  extensionPath,
  "--no-mcp",
  "--no-skills",
  "--no-prompt-templates",
  "--no-context-files",
  "--no-themes",
  "--no-approve",
  "--offline",
];

function listedModelIds(stdout: string): Array<string> {
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/u))
    .flatMap((parts) => (parts[0] === "claude" && parts[1] !== undefined ? [parts[1]] : []));
}

async function listPiModels(agentDir: string, query: string): Promise<Array<string>> {
  const { stdout } = await execFileAsync(
    process.execPath,
    [piCliPath, ...basePiArgs, "--list-models", query],
    {
      cwd: repository,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    },
  );

  return listedModelIds(stdout);
}

describe("model table", () => {
  test("offers the thinking levels each model's effort setting supports, matching Pi's anthropic catalog", () => {
    const levels = Object.fromEntries(
      models.map(({ id, reasoning, thinkingLevelMap }) => [
        id,
        getSupportedThinkingLevels(modelFixture({ id, reasoning, thinkingLevelMap })),
      ]),
    );

    const adaptive = ["low", "medium", "high", "xhigh", "max"];
    expect(levels).toStrictEqual({
      "claude-5.5-sonnet": adaptive,
      "claude-5.5-opus": adaptive,
      "claude-5.2-fable": ["minimal", ...adaptive],
      "claude-5.5-haiku": adaptive,
      "claude-4.5-haiku": ["off", "minimal", "low", "medium", "high"],
    });
  });

  test("declares coherent limits, zero subscription costs and image input", () => {
    for (const model of models) {
      expect(model.maxTokens).toBeLessThan(model.contextWindow);
      expect(model.cost).toStrictEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      expect(model.reasoning).toBe(true);
    }
  });

  test("labels every model as Agent SDK and ranks only claude-4.5-haiku as secondary", () => {
    for (const model of models) {
      expect(model.label).toBe("Agent SDK");
      expect(model.name).not.toContain("(official Agent SDK)");
    }

    expect(Object.fromEntries(models.map(({ id, rank }) => [id, rank]))).toStrictEqual({
      "claude-5.5-sonnet": undefined,
      "claude-5.5-opus": undefined,
      "claude-5.2-fable": undefined,
      "claude-5.5-haiku": undefined,
      "claude-4.5-haiku": 1,
    });
  });
});

describe("real Pi model listing and resolution", () => {
  test("lists claude-5.5-haiku before claude-4.5-haiku, matches Agent SDK label, and resolves fuzzy haiku", async () => {
    const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-models-")));

    try {
      const haikuIds = await listPiModels(agentDir, "haiku");
      expect(haikuIds).toStrictEqual(["claude-5.5-haiku", "claude-4.5-haiku"]);

      const claudeIds = await listPiModels(agentDir, "claude");
      expect(claudeIds).toStrictEqual([
        "claude-5.2-fable",
        "claude-5.5-haiku",
        "claude-5.5-opus",
        "claude-5.5-sonnet",
        "claude-4.5-haiku",
      ]);

      const labeledIds = await listPiModels(agentDir, "Agent SDK");
      expect(labeledIds).toStrictEqual(claudeIds);

      const client = new RpcClient({
        cliPath: piCliPath,
        cwd: repository,
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        args: [...basePiArgs, "--no-session", "--model", "haiku"],
      });

      try {
        await client.start();
        const state = await client.getState();
        expect(state.model).toMatchObject({
          provider: "claude",
          id: "claude-5.5-haiku",
          name: "Claude Haiku 5.5",
          label: "Agent SDK",
        });
      } finally {
        await client.stop();
      }
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe("formatModelStatus", () => {
  test("lists each family with its observation and flags mismatches", () => {
    const text = formatModelStatus(
      new Map([
        ["claude-fable-5-2", "claude-fable-5-2"],
        ["haiku", "claude-haiku-4-5-20251001"],
        ["claude-haiku-4-5", "claude-haiku-4-5-20251001"],
        ["opus", "claude-opus-5-2"],
      ]),
    );

    expect(text).toBe(
      [
        "Models:",
        "  claude-5.5-sonnet → sonnet → not observed yet",
        "  claude-5.5-opus → opus → claude-opus-5-2 (expected claude-opus-5-5)",
        "  claude-5.2-fable → claude-fable-5-2 → claude-fable-5-2",
        "  claude-5.5-haiku → haiku → claude-haiku-4-5-20251001 (expected claude-haiku-5-5)",
        "  claude-4.5-haiku → claude-haiku-4-5 → claude-haiku-4-5-20251001",
      ].join("\n"),
    );
  });
});
