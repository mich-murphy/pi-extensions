import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import piArtifacts from "../index.ts";
import { runCommand } from "./run-command.ts";

const TOOLS = [
  "artifacts_publish",
  "artifacts_list",
  "artifacts_download",
  "artifacts_update",
  "artifacts_delete",
];

async function load() {
  const tools: Array<string> = [];
  const commands: Array<string> = [];
  await piArtifacts({
    registerTool: ({ name }) => {
      tools.push(name);
    },
    registerCommand: (name) => {
      commands.push(name);
    },
    exec: runCommand,
  });

  return { tools, commands };
}

describe("extension factory", () => {
  let root = "";

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-artifacts-index-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("offers tools once the agent directory names a destination", async () => {
    await expect(load()).resolves.toStrictEqual({ tools: [], commands: ["artifacts"] });

    const acme = { name: "Acme", url: "https://artifacts.acme.example", roots: ["~/acme"] };
    writeFileSync(
      join(root, "pi-artifacts.json"),
      JSON.stringify({ version: 2, destinations: [acme] }),
    );

    await expect(load()).resolves.toStrictEqual({ tools: TOOLS, commands: ["artifacts"] });
  });

  test("keeps its tools when the settings are broken, so they can say why", async () => {
    writeFileSync(join(root, "pi-artifacts.json"), "{broken");

    await expect(load()).resolves.toMatchObject({ tools: TOOLS });
  });
});
