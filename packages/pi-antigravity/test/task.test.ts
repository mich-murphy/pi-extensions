import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { describe, expect, test } from "vitest";
import { runTask } from "../task.ts";
import type { ChoosePermission, Progress } from "../task.ts";
import { fakeAgent } from "./fake-agent.ts";

function options(choosePermission: ChoosePermission, signal?: AbortSignal) {
  const progress: Array<Progress> = [];

  return {
    progress,
    options: {
      cwd: "/work",
      task: "add a test",
      signal,
      choosePermission,
      onProgress: (update: Progress) => {
        progress.push(update);
      },
    },
  };
}

const unused: ChoosePermission = async () => {
  throw new Error("no permission expected");
};

function titleOf(request: RequestPermissionRequest): string {
  return request.toolCall.title ?? "";
}

describe("runTask", () => {
  test("collects reply text and ignores thoughts", async () => {
    const { progress, options: run } = options(unused);

    const outcome = await runTask(fakeAgent("reply"), run);

    expect(outcome).toStrictEqual({ text: "Done: add a test", steps: [], stopReason: "end_turn" });
    expect(progress.map((item) => item.text)).toStrictEqual(["Done: ", "Done: add a test"]);
  });

  test("passes the chosen permission option back to the agent", async () => {
    const asked: Array<string> = [];
    const { options: run } = options(async (request) => {
      asked.push(titleOf(request));
      return "allow";
    });

    const outcome = await runTask(fakeAgent("permission"), run);

    expect(asked).toStrictEqual(["Edit README.md"]);
    expect(outcome).toStrictEqual({
      text: "permission: allow",
      steps: [{ title: "Edit README.md", status: "completed" }],
      stopReason: "end_turn",
    });
  });

  test("answers cancelled when no option is chosen", async () => {
    const { options: run } = options(async () => undefined);

    const outcome = await runTask(fakeAgent("permission"), run);

    expect(outcome.text).toBe("permission: cancelled");
    expect(outcome.steps).toStrictEqual([{ title: "Edit README.md", status: "failed" }]);
  });

  test("reports a stop reason other than end_turn", async () => {
    const { options: run } = options(unused);

    const outcome = await runTask(fakeAgent("refuse"), run);

    expect(outcome.stopReason).toBe("refusal");
  });

  test("cancels the turn when the signal aborts", async () => {
    const abort = new AbortController();
    const { options: run } = options(unused, abort.signal);
    const pending = runTask(fakeAgent("hang"), run);

    setTimeout(() => {
      abort.abort();
    }, 20);

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
  });

  test("rejects when the agent needs a sign-in", async () => {
    const { options: run } = options(unused);

    await expect(runTask(fakeAgent("unsigned"), run)).rejects.toMatchObject({
      code: -32_000,
    });
  });
});
