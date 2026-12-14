import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { createAgentSdkStream } from "../bridge";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunnerOptions, RunSdkQuery } from "../sdk/runner";
import { contextFixture, drain, resultMessage, sonnet } from "./fixtures";

const installed: RunnerOptions = {
  claudeExecutable: "/usr/bin/claude",
  sdkEnvironment: { PATH: "/bin" },
};

const readTool = {
  name: "read",
  description: "Read fixture",
  parameters: Type.Object({ path: Type.String() }),
};

async function shownToUser(query: RunSdkQuery, collaborators: RunnerOptions, tools = [readTool]) {
  const run = createClaudeAgentSdkRunner({ ...collaborators, runSdkQuery: query });
  const context = contextFixture({ messages: [{ role: "user", content: "hi" }], tools });
  const events = await drain(createAgentSdkStream({ model: sonnet, context, options: {}, run }));
  const terminal = events.at(-1);
  assert(terminal?.type === "error", "test setup: expected the turn to fail");

  return terminal.error.errorMessage;
}

describe("startup failures reach the user", () => {
  test("a Claude Code older than the minimum asks for `claude update`", async () => {
    const message = await shownToUser(async function* oldClaude() {
      yield { type: "system", subtype: "init", claude_code_version: "2.1.316" };
      yield resultMessage();
    }, installed);

    expect(message).toBe(
      "Claude Code 2.1.316 is too old; 2.1.317 or newer is required. Run `claude update`.",
    );
  });

  test("a tool catalogue Pi cannot advertise faithfully (unnamed tool) fails before the query starts", async () => {
    let started = false;
    const unnamed = { ...readTool, name: "" };

    const message = await shownToUser(
      async function* neverStarted() {
        started = true;
        yield resultMessage();
      },
      installed,
      [unnamed],
    );

    expect(message).toBe("Two tools share a name, or one has none, so nothing was sent to Claude.");
    expect(started).toBe(false);
  });
});
