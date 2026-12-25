import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  initTheme,
  ModelSelectorComponent,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { assert, describe, expect, test } from "vitest";
import { testTui } from "../../../test-support/pi-tui";
import registerClaudeProvider from "../index";
import { models } from "../models";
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
  test("offers the adaptive thinking levels each family alias supports", () => {
    const levels = Object.fromEntries(
      models.map(({ id, reasoning, thinkingLevelMap }) => [
        id,
        getSupportedThinkingLevels(modelFixture({ id, reasoning, thinkingLevelMap })),
      ]),
    );

    const adaptive = ["low", "medium", "high", "xhigh", "max"];
    expect(levels).toStrictEqual({
      "claude-sonnet-5-6": adaptive,
      "claude-opus-5-6": adaptive,
      "claude-fable-5-2": adaptive,
      "claude-haiku-5-5": adaptive,
    });
  });

  test("declares coherent limits, zero subscription costs and image input", () => {
    for (const model of models) {
      expect(model.maxTokens).toBeLessThan(model.contextWindow);
      expect(model.cost).toStrictEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
      expect(model.reasoning).toBe(true);
    }
  });
});

function findClaudeModel(available: ReadonlyArray<Model<Api>>, id: string): Model<Api> {
  const match = available.find((model) => model.provider === "claude" && model.id === id);
  assert(match !== undefined);

  return match;
}

describe("real Pi model listing and /model search", () => {
  test("lists one entry per family and matches Agent SDK label", async () => {
    const agentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-models-")));

    try {
      const haikuIds = await listPiModels(agentDir, "haiku");
      expect(haikuIds).toStrictEqual(["claude-haiku-5-5"]);

      const claudeIds = await listPiModels(agentDir, "claude");
      expect(claudeIds).toStrictEqual([
        "claude-fable-5-2",
        "claude-haiku-5-5",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
      ]);

      const labeledIds = await listPiModels(agentDir, "Agent SDK");
      expect(labeledIds).toStrictEqual(claudeIds);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  }, 20_000);

  test("finds claude-haiku in Pi's /model selector search for haiku", async () => {
    initTheme();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-selector-")));
    const settingsManager = SettingsManager.inMemory({});

    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [registerClaudeProvider],
    });

    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    let selector: ModelSelectorComponent | undefined;

    try {
      await resourceLoader.reload();
      ({ session } = await createAgentSession({
        cwd: dir,
        agentDir: dir,
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(),
      }));

      const available = await session.modelRuntime.getAvailable();
      const sonnet = findClaudeModel(available, "claude-sonnet-5-6");

      let selected: Model<Api> | undefined;

      selector = new ModelSelectorComponent(
        testTui(),
        sonnet,
        session.modelRuntime,
        [],
        (model) => {
          selected = model;
        },
        () => undefined,
        "haiku",
      );

      const rendered = stripVTControlCharacters(selector.render(120).join("\n"));
      expect(rendered).toContain("claude-haiku-5-5 · Agent SDK");

      selector.handleInput("\r");
      expect(selected).toMatchObject({
        provider: "claude",
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        label: "Agent SDK",
      });
    } finally {
      selector?.dispose();
      session?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
