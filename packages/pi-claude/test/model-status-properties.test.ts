import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { formatModelStatus, models } from "../models";
import type { SdkModelConfig } from "../models";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { drain, modelFixture, requestFixture, resultMessage, streamEvent } from "./fixtures";

const routes = ["dated", "wrong-family", "unknown", "canonical"] as const;

function drawTrace(tc: TestCase) {
  const first = tc.draw(sampledFrom(models), "first selector");
  const other = tc.draw(
    sampledFrom(models.filter(({ sdkModel }) => sdkModel !== first.sdkModel)),
    "other selector",
  );
  const tail = tc.draw(integers({ minValue: 1, maxValue: 4 }), "additional observations");
  const order = [
    first,
    other,
    first,
    ...Array.from({ length: tail }, () => tc.draw(sampledFrom(models))),
  ];
  return order.map((model, index) => {
    const mode =
      (["wrong-family", "unknown", "dated", "canonical"] as const)[index] ??
      tc.draw(sampledFrom(routes), "observation kind");
    const major = tc.draw(integers({ minValue: 5, maxValue: 9 }), "major version");
    const minor = tc.draw(integers({ minValue: 0, maxValue: 9 }), "minor version");
    const date = tc.draw(integers({ minValue: 1, maxValue: 28 }), "dated variant day");
    const different = tc.draw(
      sampledFrom(models.filter(({ sdkModel }) => sdkModel !== model.sdkModel)),
      "mismatched family",
    );
    const canonical = `claude-${model.sdkModel}-${major}-${minor}`;
    const value = {
      "wrong-family": `claude-${different.sdkModel}-${major}-${minor}`,
      unknown: `claude-other-variant-${date}`,
      dated: `${canonical}-202601${String(date).padStart(2, "0")}`,
      canonical,
    }[mode];
    return { model, mode, value };
  });
}

type Observation = ReturnType<typeof drawTrace>[number];

function expectedRow(model: SdkModelConfig, seen: Observation | undefined) {
  const mismatched = seen?.mode === "wrong-family" || seen?.mode === "unknown";
  const expected = mismatched ? ` (expected ${model.sdkModel} family)` : "";
  return `  ${model.id} → ${model.sdkModel} → ${seen?.value ?? "not observed yet"}${expected}`;
}

function observationFixture() {
  const observations = new Map<string, string>();
  let value = "";
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    modelObserver: ({ selector, canonicalModel }) => {
      observations.set(selector, canonicalModel);
    },
    async *runSdkQuery() {
      yield streamEvent({
        type: "message_start",
        message: { model: value, usage: { input_tokens: 1, output_tokens: 0 } },
      });
      yield resultMessage();
    },
  });
  return {
    observations,
    async record(observation: Observation) {
      value = observation.value;
      const events = await drain(
        run(requestFixture(), modelFixture({ id: observation.model.id }), {}),
      );
      assert.equal(events.at(-1)?.type, "done");
    },
  };
}

const statusReach = [...routes, "overwrite", "multiple selectors", "unseen selector"] as const;

function assertRows(
  actual: ReadonlyMap<string, string>,
  expected: ReadonlyMap<string, Observation>,
) {
  assert.deepEqual(formatModelStatus(actual).split("\n"), [
    "Models:",
    ...models.map((model) => expectedRow(model, expected.get(model.sdkModel))),
  ]);
}

async function assertTrace(tc: TestCase, hit: (label: (typeof statusReach)[number]) => void) {
  const trace = drawTrace(tc);
  const fixture = observationFixture();
  const seen = new Map<string, Observation>();
  assertRows(fixture.observations, seen);
  hit("unseen selector");
  for (const observation of trace) {
    await fixture.record(observation);
    if (seen.has(observation.model.sdkModel)) {
      hit("overwrite");
    }
    seen.set(observation.model.sdkModel, observation);
    assertRows(fixture.observations, seen);
    hit(observation.mode);
  }
  assert.ok(seen.size >= 2);
  hit("multiple selectors");
}

describe("Claude model status properties", () => {
  test("projects SDK observations by selector and ignores date-only differences in status rows", async () => {
    await reachRun(propertySettings(85), statusReach, assertTrace);
  });
});
