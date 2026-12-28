import { Hegel } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import type { RunRule } from "../contract.ts";
import { runRewriteRule, runSelectedRewriteRules } from "../rewrite.ts";
import type { SelectedRewriteRule } from "../rewrite.ts";
import { bashExchange } from "./router-fixture.ts";

const user = { role: "user", content: "original", timestamp: 1 } as const;
const input = {
  request: { model: "auto", context: { systemPrompt: "", messages: [user] }, options: {} },
  profile: { id: "auto", maxThinkingLevel: null, contextRewritingComponents: [] },
};
const diff = { kind: "builtin", rule_id: "compact_git_diff", version: 1, priority: 1 } as const;
const status = { kind: "builtin", rule_id: "compact_git_status", version: 1, priority: 2 } as const;
const grep = { kind: "builtin", rule_id: "compact_grep", version: 1, priority: 3 } as const;

function custom(rule_id: string, priority: number): SelectedRewriteRule {
  return { kind: "custom", rule_id, priority, version: 1, source: rule_id };
}

const appendPrompt: RunRule = async (source, call) => {
  if (call.method !== "rewrite") {
    throw new Error("Expected rewrite");
  }
  return {
    ok: true,
    value: { systemPrompt: `${call.input.request.context.systemPrompt ?? ""}${source};` },
    loadMs: 1,
    runMs: 2,
  };
};

const runSelected = async (rules: ReadonlyArray<SelectedRewriteRule>) =>
  runSelectedRewriteRules({
    input,
    rules,
    runRule: appendPrompt,
  });

describe("rewrite runner", () => {
  test("L4/C5: order does not depend on selection order and rules see earlier output", async () => {
    const first = custom("first", 1);
    const second = custom("second", 2);
    const forward = await runSelected([first, second]);
    await expect(runSelected([second, first])).resolves.toStrictEqual(forward);
    expect(Result.getOrThrow(forward).context.systemPrompt).toBe("first;second;");
  });

  test(
    "Y2: executes in ascending priority and then UTF-16 rule ID order",
    async () => {
      await new Hegel(async (tc) => {
        const entries = tc.draw(
          arrays(sampledFrom(["v-a", "v0", "a", "z", "1", "v"]), {
            minSize: 2,
            maxSize: 6,
            unique: true,
          }),
        );
        const rules = entries.map((id) =>
          custom(id, tc.draw(integers({ minValue: -1, maxValue: 1 }))),
        );
        const expected = [-1, 0, 1]
          .flatMap((priority) =>
            rules
              .filter((rule) => rule.priority === priority)
              .map(({ rule_id }) => rule_id)
              .toSorted(),
          )
          .join(";");
        const result = await runSelectedRewriteRules({
          input,
          rules,
          runRule: appendPrompt,
        });
        expect(Result.getOrThrow(result).context.systemPrompt).toBe(`${expected};`);
      })
        .settings(propertySettings())
        .run();
    },
    propertyTimeout(5000),
  );

  test("Y3: a custom priority-2 rule runs after diff and before status and grep", async () => {
    const diffs = [
      "diff --git a/file b/file",
      "@@ -0,0 +1,130 @@",
      ...Array.from({ length: 130 }, () => "+diff line"),
    ].join("\n");
    const gitDiff = bashExchange("git diff", diffs, "diff");
    const gitStatus = bashExchange(
      "git status",
      "On branch main\nUntracked files:\n\tfile",
      "status",
    );
    const rg = bashExchange(
      "rg -n x",
      Array.from({ length: 40 }, (_, i) => `f:${i}:line`).join("\n"),
      "grep",
    );
    const messages = [
      gitDiff.assistant,
      gitDiff.result,
      gitStatus.assistant,
      gitStatus.result,
      rg.assistant,
      rg.result,
    ];
    const runRule = vi.fn<RunRule>(appendPrompt);
    const complete = await runSelectedRewriteRules({
      input: { ...input, request: { ...input.request, context: { messages } } },
      rules: [grep, status, custom("a-custom", 2), diff],
      runRule,
    });
    const seen = JSON.stringify(runRule.mock.calls[0]?.[1]);
    expect(seen).toContain("more changed lines");
    expect(seen).toContain("On branch main");
    expect(seen).not.toContain("more matches");
    const rewritten = Result.getOrThrow(complete).context.messages;
    expect(JSON.stringify(rewritten)).toContain("more matches");
    expect(rewritten[3]).toMatchObject({
      content: [{ type: "text", text: "## main\n?? file" }],
    });
  });

  test("W11: a built-in failure stops the rewrite instead of returning the original context", async () => {
    const { assistant, result } = bashExchange("git diff", "diff --git a/f b/f");
    const call = assistant.content[0];
    assert(call?.type === "toolCall");
    Object.defineProperty(call.arguments, "command", {
      enumerable: false,
      get: () => {
        throw new Error("unreadable result");
      },
    });
    const request = { ...input.request, context: { messages: [assistant, result] } };
    await expect(
      runRewriteRule({
        rule: { kind: "inline", source: "unused" },
        runRule: async () => ({
          ok: true,
          value: { messages: request.context.messages },
          loadMs: 0,
          runMs: 0,
        }),
        input: { ...input, request },
      }),
    ).resolves.toMatchObject({ _tag: "Success" });
    const outcome = await runRewriteRule({
      rule: diff,
      runRule: appendPrompt,
      input: { ...input, request },
    });
    expect(outcome).toStrictEqual(
      Result.fail({ phase: "execute", rule_id: diff.rule_id, message: "unreadable result" }),
    );
  });
});
