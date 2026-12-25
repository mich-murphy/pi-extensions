import assert from "node:assert/strict";
import { join } from "node:path";
import { formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import type { ModelRef, SessionProjection } from "../prompt-epoch";
import { ToggleStateUnavailable } from "../state";
import {
  fileChoices,
  fixtureResource,
  fixtureSkill,
  guardCall,
  policyHooks,
  withPolicyDirectory,
} from "./policy-property-fixture";

const choices = tuples(booleans(), booleans(), booleans());
type Visibility = [boolean, boolean, boolean];

function lifecycle(root: string, suffix: number) {
  const path = join(root, "AGENTS.md");
  const skills = ["alpha", "beta"].map((label) =>
    fixtureSkill(fixtureResource(join(root, `${label}-${suffix}`, "SKILL.md"), "skill", label)),
  );
  const contextFiles = [{ path, content: "Project guidance" }];
  const ids = [path, ...skills.map(({ filePath }) => filePath)];
  const failure = Result.fail(
    new ToggleStateUnavailable(
      "load",
      join(root, "state.json"),
      "EACCES",
      new Error("fixture load error"),
    ),
  );
  let unavailable = true;
  let desired: Visibility = [true, true, true];
  let messages: SessionProjection["messages"] = [];
  const current = () =>
    fileChoices(ids.map((id, i) => [id, desired[i] === true ? "enabled" : "disabled"]));
  const hooks = policyHooks({
    load: () => (unavailable ? failure : Result.succeed(current())),
    set: () => Result.succeed(current()),
  });
  const context = {
    ui: { notify: () => undefined },
    sessionManager: {
      getSessionId: () => "property-recovery",
      buildSessionProjection: () => ({ messages, entries: [] }),
    },
  };
  const call = guardCall(root, hooks.tool);

  return {
    step(fault: boolean, selection: Visibility) {
      unavailable = fault;
      desired = selection;
    },
    prompt(
      model?: ModelRef,
      selectedTools: ReadonlyArray<string> = ["read"],
      hiddenTools: ReadonlyArray<string> = [],
    ) {
      const options = {
        cwd: root,
        sections: {},
        skills,
        contextFiles,
        selectedTools: [...selectedTools],
        hiddenTools: [...hiddenTools],
      };
      const result = hooks.prompt(
        { systemPrompt: "base", systemPromptOptions: options },
        { ...context, model },
      );
      return {
        result,
        listed: [
          ...options.contextFiles.map((file) => file.path),
          ...options.skills.map((skill) => skill.filePath),
        ],
      };
    },
    freeze(visibility: Visibility) {
      const sections = {
        project_context: visibility[0]
          ? `<project_instructions path="${path}">Project guidance</project_instructions>`
          : null,
        skills: formatSkillsForPrompt(skills.filter((_, i) => visibility[i + 1] === true)),
      };
      const systemMessage = { role: "system", content: "", sections, timestamp: 1 };
      messages = [systemMessage, { role: "assistant" }];
    },
    async reads(fault: boolean, visibility: Visibility) {
      for (const [i, id] of ids.entries()) {
        const result = await call({ toolName: "read", input: { path: id } }, null);
        assert.equal(result?.block ?? false, fault || visibility[i] !== true, id);
        if (result) {
          assert.equal(result.reason.includes("could not read its settings"), fault);
          assert.match(result.reason, /do not retry it with any path or tool/u);
          assert.doesNotMatch(
            result.reason,
            /on purpose|the user has been told|command did not run/u,
          );
        }
      }
      assert.equal(
        await call({ toolName: "read", input: { path: "unrelated.md" } }, null),
        undefined,
      );
    },
    ids,
    close: hooks.close,
  };
}

async function checkFrozen(
  run: ReturnType<typeof lifecycle>,
  frozen: Visibility,
  fault: boolean,
  desired: Visibility,
): Promise<void> {
  run.step(fault, desired);
  const compat = { supportsMidConvoSystemMessages: true };
  const current = [frozen[0], desired[1], desired[2]];
  const openai = { provider: "openai", id: "m", compat };
  for (const [model, expected, tools, hiddenTools] of [
    [undefined, frozen],
    [{ provider: "claude", id: "m", compat }, frozen],
    [{ provider: "openai", id: "m" }, frozen],
    [{ provider: "openai", id: "m", compat: { supportsMidConvoSystemMessages: false } }, frozen],
    [openai, fault ? frozen : current],
    [openai, fault ? frozen : current, ["bash"], ["bash"]],
    [openai, frozen, ["edit"]],
  ] as const) {
    const { listed, result } = run.prompt(model, tools, hiddenTools);
    assert.deepEqual(
      listed,
      run.ids.filter((_, i) => expected[i] === true),
    );
    const changed = desired.some((visible, i) => visible !== expected[i]);
    if (fault || !changed) {
      assert.equal(result, undefined);
    } else {
      assert.deepEqual(
        result !== undefined && "message" in result ? result.message.details.visible : undefined,
        run.ids.filter((_, i) => desired[i] === true).toSorted(),
      );
    }
  }
  await run.reads(fault, desired);
}

function drawLifecycle(tc: TestCase) {
  const initial = tc.draw(choices, "policy before first answer");
  const invert: Visibility = [!initial[0], !initial[1], !initial[2]];
  const tail = tc.draw(
    arrays(tuples(sampledFrom(["fault", "recover"]), choices), { maxSize: 3 }),
    "frozen policy transitions",
  );
  return { initial, invert, tail, suffix: tc.draw(integers({ minValue: 0, maxValue: 31 })) };
}

const lifecycleLabels = [
  "initial-fault",
  "frozen-fault-after-toggle",
  "recovered-read",
  "unrelated-during-fault",
] as const;

describe("policy lifecycle properties", () => {
  test("after a state fault OpenAI can restore both skills while instructions still use a note", async () => {
    await withPolicyDirectory(async (root) => {
      const run = lifecycle(root, 0);
      try {
        run.freeze([false, false, false]);
        run.step(true, [true, true, true]);
        const model = {
          provider: "openai",
          id: "m",
          compat: { supportsMidConvoSystemMessages: true },
        };
        assert.deepEqual(run.prompt(model).listed, []);
        run.step(false, [true, true, true]);
        const { listed, result } = run.prompt(model);
        assert.deepEqual(listed, run.ids.slice(1));
        assert.deepEqual(run.prompt(model, ["edit"]).listed, []);
        assert.ok(result);
        assert.ok("message" in result);
        assert.match(result.message.content, /Enabled instructions:/u);
        assert.doesNotMatch(result.message.content, /Enabled skills:/u);
      } finally {
        run.close();
      }
    });
  });

  test(
    "state faults preserve initial and frozen prompts while reads fail closed and recover",
    async () => {
      await withPolicyDirectory(async (root) =>
        reachRun(propertySettings(100), lifecycleLabels, async (tc, hit) => {
          const { initial, invert, tail, suffix } = drawLifecycle(tc);
          const run = lifecycle(root, suffix);
          try {
            assert.deepEqual(run.prompt(), { result: undefined, listed: run.ids });
            await run.reads(true, initial);
            hit("initial-fault");
            hit("unrelated-during-fault");
            run.step(false, initial);
            assert.deepEqual(
              run.prompt().listed,
              run.ids.filter((_, i) => initial[i] === true),
            );
            run.freeze(initial);
            await checkFrozen(run, initial, true, invert);
            hit("frozen-fault-after-toggle");
            await checkFrozen(run, initial, false, [true, invert[1], invert[2]]);
            hit("recovered-read");
            for (const [mode, desired] of tail) {
              await checkFrozen(run, initial, mode === "fault", desired);
            }
          } finally {
            run.close();
          }
        }),
      );
    },
    propertyTimeout(5000, 100),
  );
});
