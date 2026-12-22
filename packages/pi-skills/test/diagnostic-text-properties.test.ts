import assert from "node:assert/strict";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { ToggleStateMalformed, ToggleStateUnavailable } from "../state";
import {
  fileChoices,
  fixtureResource,
  fixtureSkill,
  guardCall,
  policyHooks,
  withPolicyDirectory,
} from "./policy-property-fixture";

const labels = [
  "bidi-and-mixed-case-url",
  "escape-pushes-over-budget",
  "two-resource-labels",
] as const;
const control = /\p{Cc}|\p{Bidi_Control}/u;
const secret = /private-token|https?:\/\//iu;

function drawDiagnostic(tc: TestCase) {
  const scheme = tc.draw(sampledFrom(["HtTp", "hTTpS", "HTTPS"]));
  const terminal = tc.draw(sampledFrom(["\u001b", "\u009b", "\r", "\u0007"]));
  const bidi = tc.draw(sampledFrom(["\u202e", "\u2067", "\u061c"]));
  const fill = tc.draw(sampledFrom(["界", "é", "e\u0301"]));
  const budget = tc.draw(integers({ minValue: 490, maxValue: 525 }));
  return { scheme, terminal, bidi, tail: fill.repeat(Math.floor(budget / fill.length)) };
}

function assertSafe(text: string, head: string, escaped: ReadonlyArray<string>, bound: number) {
  assert.equal(control.test(text), false, "no raw terminal or bidi controls");
  assert.equal(secret.test(text), false, "configured URL is not reflected");
  assert.ok(text.includes(head), "actionable subject is retained");
  assert.ok(text.includes("[URL omitted]"));
  assert.ok(text.length <= bound, `diagnostic length ${text.length} > ${bound}`);
  for (const character of escaped) {
    assert.ok(text.includes(`\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`));
  }
}

async function assertComposedDiagnostics(root: string, draw: ReturnType<typeof drawDiagnostic>) {
  const payload = `${draw.terminal}${draw.bidi} ${draw.scheme}://example.invalid/private-token ${draw.tail}`;
  const characters = [draw.terminal, draw.bidi];
  const alpha = join(root, "alpha/SKILL.md");
  const beta = join(root, "beta/SKILL.md");
  const skills = [
    fixtureSkill(fixtureResource(alpha, "skill", "alpha")),
    fixtureSkill(fixtureResource(beta, "skill", `beta ${payload}`)),
  ];
  const state = Result.succeed(
    fileChoices([
      [alpha, "disabled"],
      [beta, "disabled"],
    ]),
  );
  const hooks = policyHooks({ load: () => state, set: () => state });
  const ctx = {
    ui: { notify: () => undefined },
    model: undefined,
    sessionManager: {
      getSessionId: () => "diagnostic-property",
      buildSessionProjection: () => ({ entries: [], messages: [] }),
    },
  };
  try {
    hooks.prompt(
      { systemPrompt: "base", systemPromptOptions: { cwd: root, sections: {}, skills } },
      ctx,
    );
    const call = guardCall(root, hooks.tool);
    const refused = await call(
      { toolName: "bash", input: { command: `cat '${alpha}' '${beta}'` } },
      { parentSession: "missing-parent" },
    );
    assert.equal(refused?.block, true);
    const reason = refused?.reason ?? "";
    const [name, consequence] = reason.split(". This command did not run.");
    const prefix = "/skills blocked access to ";
    assertSafe(name ?? "", `${prefix}skill "alpha", skill "beta`, characters, 512 + prefix.length);
    assert.match(
      consequence ?? "",
      /Continue without them, do not retry them with any path or tool/u,
    );
    assertStateDiagnostics(payload, characters);
  } finally {
    hooks.close();
  }
}

function assertStateDiagnostics(payload: string, characters: ReadonlyArray<string>) {
  const malformed = new ToggleStateMalformed(`state-${payload}`, `resource-${payload}`).message;
  const unavailable = new ToggleStateUnavailable(
    "update",
    `state-${payload}`,
    `err-${payload}`,
    new Error("private-token"),
  ).message;
  for (const message of [malformed, unavailable]) {
    assertSafe(message, "state-", characters, 1200);
    assert.match(message, /\.\.\./u);
  }
  assert.match(malformed, /invalid entry for resource-/u);
  assert.match(unavailable, /file system reported err-/u);
}

describe("diagnostic composition properties", () => {
  test(
    "composed refusals and state diagnostics retain context without hostile text",
    async () => {
      const hits = await withPolicyDirectory(async (root) =>
        reachRun(propertySettings(100), labels, async (tc, hit) => {
          await assertComposedDiagnostics(root, drawDiagnostic(tc));
          hit("bidi-and-mixed-case-url");
          hit("escape-pushes-over-budget");
          hit("two-resource-labels");
        }),
      );
      expect(hits.size).toBe(labels.length);
    },
    propertyTimeout(5000, 100),
  );
});
