import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { describe, expect, test } from "vitest";
import { agyRunner } from "../process.ts";
import type { Scenario } from "./fake-agent.ts";

const FAKE_AGY = new URL("fixtures/fake-agy.ts", import.meta.url).pathname;

function runner(scenario: Scenario, args: ReadonlyArray<string> = [FAKE_AGY, "acp"]) {
  return agyRunner({
    file: process.execPath,
    args,
    env: { ...process.env, FAKE_AGY_SCENARIO: scenario },
  });
}

function task(cwd: string, signal?: AbortSignal) {
  return {
    cwd,
    task: "say hi",
    signal,
    choosePermission: async () => undefined,
    onProgress: () => undefined,
  };
}

describe("agyRunner", () => {
  test("runs a task through the child in the given directory", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-antigravity-")));

    const outcome = await runner("reply")(task(cwd));

    expect(outcome).toMatchObject({ text: "Done: say hi", stopReason: "end_turn" });
  });

  test("explains a missing sign-in", async () => {
    await expect(runner("unsigned")(task(tmpdir()))).rejects.toThrow(
      /Antigravity is not signed in \(Authentication required\)\. Run agy in a terminal/u,
    );
  });

  test("names the missing binary", async () => {
    const missing = agyRunner({ file: "/nonexistent/agy", args: ["acp"] });

    await expect(missing(task(tmpdir()))).rejects.toThrow(
      'Antigravity CLI not found at "/nonexistent/agy". Install it, or set PI_ANTIGRAVITY_PATH to agy.',
    );
  });

  test("includes stderr when the child exits early", async () => {
    await expect(runner("reply", [FAKE_AGY, "chat"])(task(tmpdir()))).rejects.toThrow(
      /Antigravity failed: .*\n\nagy stderr:\nfake agy: unexpected arguments chat/su,
    );
  });

  test("stops the child when the task is cancelled", async () => {
    const abort = new AbortController();
    const pending = runner("hang")(task(tmpdir(), abort.signal));

    setTimeout(() => {
      abort.abort();
    }, 500);

    await expect(pending).resolves.toMatchObject({ stopReason: "cancelled" });
  });
});
