import assert from "node:assert/strict";
import { Effect } from "effect";
import { ClaudeUsageQueries, inspectClaudeUsage } from "../sdk-usage";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { requestFixture, sonnet } from "./fixtures";

async function generate(): Promise<void> {
  const executable = process.env.PI_CLAUDE_PATH;
  assert(executable !== undefined);
  const signal = AbortSignal.timeout(5000);
  const run = createClaudeAgentSdkRunner({ claudeExecutable: executable });
  const text: Array<string> = [];
  for await (const event of run(requestFixture(), sonnet, { signal })) {
    if (event.type === "text_delta") {
      text.push(event.text);
    }
    assert.notEqual(event.type, "failed");
  }
  assert.deepEqual(text, ["spawn-fixture-ok"]);
}

async function usage(): Promise<void> {
  const result = await Effect.runPromise(
    inspectClaudeUsage().pipe(Effect.provide(ClaudeUsageQueries.layer)),
  );
  assert.equal(result.subscriptionType, "max");
}

const actions = { generate, usage };
const phase = process.env.PI_SPAWN_FIXTURE_PHASE;
assert(phase === "usage" || phase === "generate");
await actions[phase]();
