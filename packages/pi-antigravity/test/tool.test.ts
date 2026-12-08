import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { describe, expect, test } from "vitest";
import antigravity from "../index.ts";
import type { Runner } from "../process.ts";
import type { TaskOptions, TaskOutcome } from "../task.ts";
import { permissionChooser, runAntigravity } from "../tool.ts";
import type { TaskContext } from "../tool.ts";

const REQUEST = {
  sessionId: "s",
  toolCall: { toolCallId: "t", title: "Run npm test" },
  options: [
    { optionId: "yes", name: "Allow", kind: "allow_once" as const },
    { optionId: "no", name: "Deny", kind: "reject_once" as const },
  ],
};

function ui(answer: string | undefined) {
  const titles: Array<string> = [];
  const ctx: TaskContext = {
    hasUI: true,
    cwd: "/work",
    ui: {
      select: async (title) => {
        titles.push(title);
        return answer;
      },
    },
  };

  return { titles, ctx };
}

function textOf(result: AgentToolResult<unknown>): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function fakeRun(outcome: TaskOutcome) {
  const calls: Array<TaskOptions> = [];
  const run: Runner = async (options) => {
    calls.push(options);
    options.onProgress({ text: "partial", steps: [] });
    return outcome;
  };
  return { calls, run };
}

describe("permissionChooser", () => {
  test("rejects without a UI", async () => {
    const choose = permissionChooser({ hasUI: false, ui: ui(undefined).ctx.ui });

    await expect(choose(REQUEST, new AbortController().signal)).resolves.toBe("no");
  });

  test("returns the option the user picks", async () => {
    const { ctx, titles } = ui("Allow");

    await expect(permissionChooser(ctx)(REQUEST, new AbortController().signal)).resolves.toBe(
      "yes",
    );
    expect(titles).toStrictEqual(["Antigravity asks to run: Run npm test"]);
  });

  test("rejects when the user dismisses the dialog", async () => {
    const { ctx } = ui(undefined);

    await expect(permissionChooser(ctx)(REQUEST, new AbortController().signal)).resolves.toBe("no");
  });

  test("cancels when the request was aborted", async () => {
    const { ctx } = ui("Allow");
    const abort = new AbortController();
    abort.abort();

    await expect(permissionChooser(ctx)(REQUEST, abort.signal)).resolves.toBeUndefined();
  });
});

describe("antigravity tool", () => {
  test("returns the reply and steps, and streams progress", async () => {
    const { calls, run } = fakeRun({
      text: "All tests pass.\n",
      steps: [{ title: "npm test", status: "completed" }],
      stopReason: "end_turn",
    });
    const updates: Array<string> = [];

    const result = await runAntigravity(
      run,
      ui(undefined).ctx,
      "fix the tests",
      undefined,
      (partial) => {
        updates.push(textOf(partial));
      },
    );

    expect(calls[0]).toMatchObject({ cwd: "/work", task: "fix the tests" });
    expect(updates).toStrictEqual(["partial"]);
    expect(result).toStrictEqual({
      content: [
        { type: "text", text: "Antigravity steps:\n- [completed] npm test\n\nAll tests pass." },
      ],
      details: { steps: [{ title: "npm test", status: "completed" }], stopReason: "end_turn" },
    });
  });

  test("marks an early stop as an error", async () => {
    const { run } = fakeRun({ text: "", steps: [], stopReason: "cancelled" });

    const result = await runAntigravity(run, ui(undefined).ctx, "x", undefined, undefined);

    expect(result).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: "Antigravity sent no reply text.\n\nAntigravity stopped: cancelled.",
        },
      ],
    });
  });

  test("registers under the name antigravity", () => {
    const names: Array<string> = [];

    antigravity({
      registerTool: (tool) => {
        names.push(tool.name);
      },
    });

    expect(names).toStrictEqual(["antigravity"]);
  });
});
