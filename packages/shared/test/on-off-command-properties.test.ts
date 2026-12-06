import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { onOffCommand } from "../on-off-command";
import type { OnOffContext } from "../on-off-command";

const LABELS = [
  "unicode-trim",
  "invalid-after-off",
  "note-sees-new-state",
  "explicit-same-value",
] as const;
type Label = (typeof LABELS)[number];
type Context = OnOffContext & { readonly name: string };

function harness(initial: boolean) {
  let state = initial;
  const calls: Array<ReadonlyArray<unknown>> = [];
  const applied: Array<Context> = [];
  const command = onOffCommand<Context>({
    name: "switch",
    label: "Switch",
    description: "Switch test option",
    enabled: () => state,
    apply: (next, ctx) => {
      applied.push(ctx);
      calls.push(["apply", next]);
      state = next;
    },
    note: (next) => {
      calls.push(["note", next, state]);
      return ` Stored: ${String(state)}.`;
    },
  });
  return {
    calls,
    applied,
    read: () => state,
    edit: (next: boolean) => {
      state = next;
    },
    run: async (args: string, name: string) => {
      calls.length = 0;
      applied.length = 0;
      const ctx: Context = {
        name,
        ui: { notify: (message, level) => calls.push([level, message]) },
      };
      await command.handler(args, ctx);
      return ctx;
    },
  };
}

const ACTIONS = {
  toggle: { text: "", value: (old: boolean) => !old },
  on: { text: "on", value: () => true },
  off: { text: "off", value: () => false },
  case: { text: "ON", value: () => undefined },
  lookalike: { text: "оff", value: () => undefined },
  invisible: { text: "on\u200b", value: () => undefined },
  extra: { text: "off on", value: () => undefined },
  external: { text: "", value: () => undefined },
};

const TRIM = ["", " \t", "\u00a0\u2028", "\ufeff\u2003"];

function drawSteps(tc: TestCase) {
  return tc.draw(
    arrays(
      record({
        action: sampledFrom([
          "toggle",
          "on",
          "off",
          "case",
          "lookalike",
          "invisible",
          "extra",
          "external",
        ] as const),
        pad: sampledFrom(TRIM),
        external: booleans(),
      }),
      { minSize: 3, maxSize: 24 },
    ),
  );
}

function assertApplied(env: ReturnType<typeof harness>, ctx: Context, next: boolean): void {
  assert.equal(env.applied.length, 1);
  assert.equal(env.applied[0], ctx);
  assert.deepEqual(env.calls, [
    ["apply", next],
    ["note", next, next],
    ["info", `Switch is ${next ? "on" : "off"} for this session. Stored: ${String(next)}.`],
  ]);
}

async function assertCommandStep(
  env: ReturnType<typeof harness>,
  step: ReturnType<typeof drawSteps>[number],
  old: boolean,
  tc: TestCase,
  hit: Hit<Label>,
): Promise<boolean> {
  const { action, pad } = step;
  if (action === "external") {
    env.edit(step.external);
    return step.external;
  }
  const { text, value } = ACTIONS[action];
  const args = `${pad}${text}${pad}`;
  tc.note(`${JSON.stringify(args)} with previous state ${String(old)}`);
  const next = value(old);
  const ctx = await env.run(args, JSON.stringify(args));
  assert.equal(env.read(), next ?? old);
  if (next === undefined) {
    assert.deepEqual(env.calls, [["warning", "Usage: /switch [on|off]"]]);
    assert.equal(env.applied.length, 0);
    if (!old) {
      hit("invalid-after-off");
    }
    return old;
  }
  assertApplied(env, ctx, next);
  markApplied(step, old, next, hit);
  return next;
}

function markApplied(
  step: ReturnType<typeof drawSteps>[number],
  old: boolean,
  next: boolean,
  hit: Hit<Label>,
): void {
  if (step.pad === TRIM[2] || step.pad === TRIM[3]) {
    hit("unicode-trim");
  }
  if (old !== next) {
    hit("note-sees-new-state");
  }
  if (old === next && (step.action === "on" || step.action === "off")) {
    hit("explicit-same-value");
  }
}

async function assertCommands(tc: TestCase, hit: Hit<Label>): Promise<void> {
  let state = tc.draw(booleans());
  const env = harness(state);
  for (const step of drawSteps(tc)) {
    state = await assertCommandStep(env, step, state, tc, hit);
  }
}

describe("onOffCommand properties", () => {
  test("SH02 applies commands once in the original context before reading the note", async () => {
    await reachRun(propertySettings(), LABELS, async (tc, hit) => assertCommands(tc, hit));
  });
});
