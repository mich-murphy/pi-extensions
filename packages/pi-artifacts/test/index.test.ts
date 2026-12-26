import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { configPath } from "../config.ts";
import piArtifacts from "../index.ts";
import { fakeCloudflare } from "./fake-cloudflare.ts";

function load() {
  const tools: Array<string> = [];
  const commands: Array<string> = [];
  piArtifacts({
    registerTool: ({ name }) => {
      tools.push(name);
    },
    registerCommand: (name) => {
      commands.push(name);
    },
    exec: fakeCloudflare().exec,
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

  test("reads its settings from the agent directory", () => {
    expect(load()).toStrictEqual({ tools: [], commands: ["artifacts"] });

    writeFileSync(
      configPath(root),
      JSON.stringify({ version: 1, url: "https://example.com", token: "t".repeat(43) }),
    );

    expect(load().tools).toStrictEqual(["artifacts_publish", "artifacts_list", "artifacts_delete"]);
  });
});
