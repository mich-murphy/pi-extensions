import { rmSync } from "node:fs";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, assert, describe, expect, test } from "vitest";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet } from "./fixtures";

type SdkQueryParameters = Parameters<RunSdkQuery>[0];

const scratch: Array<string> = [];

async function startedWith(
  collaborators: RunnerOptions,
  streamOptions: SimpleStreamOptions = {},
  request = requestFixture(),
): Promise<SdkQueryParameters> {
  const captured: Array<SdkQueryParameters> = [];

  const runner = createClaudeAgentSdkRunner({
    ...collaborators,
    runSdkQuery: async function* capture(params) {
      captured.push(params);
      yield resultMessage();
    },
  });

  await drain(runner(request, sonnet, streamOptions));
  const [params] = captured;
  assert(params !== undefined, "test setup: SDK query was not started");

  return params;
}

describe("options handed to the Agent SDK", () => {
  afterEach(() => {
    for (const directory of scratch.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("denies every tool outside the Pi MCP server instead of prompting", async () => {
    const { options } = await startedWith({ claudeExecutable: "/usr/bin/claude" });

    expect(options?.permissionMode).toBe("dontAsk");
    expect(options?.allowedTools).toStrictEqual(["mcp__pi__*"]);
  });

  test("makes both deferral hooks fail closed", async () => {
    const { options } = await startedWith({ claudeExecutable: "/usr/bin/claude" });

    expect(options?.hooks?.PreToolUse?.map((matcher) => matcher.onFailure)).toStrictEqual([
      "block",
    ]);
    expect(options?.hooks?.PostToolBatch?.map((matcher) => matcher.onFailure)).toStrictEqual([
      "block",
    ]);
  });

  test("sends replayed text verbatim, without slash-command or @file expansion", async () => {
    const { options } = await startedWith({ claudeExecutable: "/usr/bin/claude" });

    expect(options?.verbatimPrompts).toBe(true);
  });
});
