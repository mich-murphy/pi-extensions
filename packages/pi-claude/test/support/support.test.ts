import { access } from "node:fs/promises";
import { join } from "node:path";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { Effect } from "effect";
import { assert, describe, expect, test } from "vitest";
import { scriptedTurn } from "../../../../test-support/scripted-turn";
import { cacheDiagnosticsTracker } from "../../cache-diagnostics";
import { writeRedirectedDiagnostic } from "../../diagnostic-output";
import { resultMessage } from "../fixtures";
import { runTurn } from "../runner-fixture";
import { readDiagnosticRows, withStderr } from "./diagnostics";
import { withClaudeHost } from "./host";
import { deliverToolBatch, scriptedQuery } from "./sdk";
import { withOfflineSession } from "./session";
import { withWorkspace } from "./workspace";

describe("Claude test support", () => {
  test("waits for each scripted pull and closes after the admitted result", async () => {
    const release = Promise.withResolvers<undefined>();
    const stopped = Promise.withResolvers<unknown>();
    const script = scriptedQuery({
      steps: [
        async (params) => {
          stopped.resolve(
            deliverToolBatch(params, [
              { tool_name: "read", tool_use_id: "probe", tool_input: { path: "fixture" } },
            ]),
          );
          await release.promise;
          return resultMessage({ terminal_reason: "hook_stopped", stop_reason: "tool_use" });
        },
        () => {
          throw new Error("unexpected suffix pull");
        },
      ],
      close() {
        throw new Error("scripted cleanup failure");
      },
    });
    const turn = runTurn(script.runSdkQuery);
    try {
      await expect(stopped.promise).resolves.toStrictEqual({
        continue: false,
        stopReason: "Stopped so that Pi can run the requested tools.",
      });
      expect(script.calls[0]?.options?.permissionMode).toBe("dontAsk");
      expect(script.pulls).toStrictEqual([{ query: 0, step: 0 }]);
      expect(script.returns).toStrictEqual([]);
    } finally {
      release.resolve(undefined);
      await turn;
    }
    await expect(turn).resolves.toStrictEqual([
      {
        type: "tool_calls",
        calls: [{ id: "probe", name: "read", arguments: { path: "fixture" } }],
      },
    ]);
    expect(script.pulls).toStrictEqual([{ query: 0, step: 0 }]);
    expect(script.returns).toStrictEqual([{ query: 0, aborted: true }]);
  });

  test("runs the registered hooks and command against the recorded host", async () => {
    await withWorkspace(async (workspace) =>
      withClaudeHost(workspace, async (host) => {
        const sections: Record<string, string> = { fixture: "Keep this." };
        host.fire("before_agent_start", { systemPromptOptions: { sections } });
        expect(sections.fixture).toBe("Keep this.");
        expect(sections["bash-output-safety"]).toContain("never cat an executable");
        expect(host.promptSections).toStrictEqual([sections]);
        expect(host.providers.get("claude")?.api).toBe("claude");
        await host.commands.get("claude")?.handler("extra-usage off", host.ctx);
        expect(host.notices).toStrictEqual([
          {
            text: "Extra Usage blocked: turns stop when the plan limit is hit. `/claude extra-usage on` allows them.",
            level: "info",
          },
        ]);
      }),
    );
  });

  test("restores stderr and the environment and removes the workspace after a throw", async () => {
    const previousHome = process.env.HOME;
    const previousWrite = Object.getOwnPropertyDescriptor(process.stderr, "write");
    const previousFlag = process.env.PI_CLAUDE_SUPPORT_FLAG;
    const previousTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
    const failure = new Error("fixture failure");
    let path = "";
    const recorded: Array<string> = [];
    await expect(
      withWorkspace(async ({ home, root }) => {
        path = root;
        process.env.PI_CLAUDE_SUPPORT_FLAG = "inside";
        assert(process.env.HOME === home, "workspace did not isolate HOME");
        await withStderr(
          async (writes) => {
            writeRedirectedDiagnostic("test line\n");
            recorded.push(...writes);
            throw failure;
          },
          { isTTY: false },
        );
      }),
    ).rejects.toBe(failure);
    await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
    assert(process.env.HOME === previousHome, "workspace did not restore HOME");
    assert(process.env.PI_CLAUDE_SUPPORT_FLAG === previousFlag, "workspace leaked a test variable");
    expect(Object.getOwnPropertyDescriptor(process.stderr, "write")).toStrictEqual(previousWrite);
    expect(Object.getOwnPropertyDescriptor(process.stderr, "isTTY")).toStrictEqual(previousTTY);
    expect(recorded).toStrictEqual(["test line\n"]);
  });

  test("reads JSONL from the real file sink without a stderr fallback", async () => {
    await withWorkspace(async ({ cwd }) => {
      const file = join(cwd, "cache.jsonl");
      await withStderr(async (writes) => {
        const track = Effect.runSync(cacheDiagnosticsTracker({ file }));
        track?.("claude/sonnet", {
          promptBlocks: [{ text: "hi", images: [] }],
          cacheBreakpoints: [],
        });
        await expect(readDiagnosticRows(file)).resolves.toStrictEqual([
          expect.objectContaining({
            type: "request",
            turn: 1,
            model: "claude/sonnet",
          }),
        ]);
        expect(writes).toStrictEqual([]);
      });
    });
  });

  test("takes a prompt through Pi and the registered prompt hook before calling the offline stream", async () => {
    await withWorkspace(async (workspace) => {
      const prompts: Array<string | undefined> = [];
      const tools: Array<Array<string>> = [];
      await withOfflineSession(
        workspace,
        {
          tools: ["read", "codemode"],
          settings: { codemode: { mode: "only" } },
          streamSimple(model, context) {
            prompts.push(getCurrentSystemPrompt(context.messages));
            tools.push(getCurrentTools(context.messages).map(({ name }) => name));
            return scriptedTurn(model, [], "Offline reply.");
          },
        },
        async (session) => {
          await session.prompt("Hello");
          expect(session.agent.state.messages.at(-1)).toMatchObject({
            role: "assistant",
            content: [{ type: "text", text: "Offline reply." }],
            stopReason: "stop",
          });
        },
      );
      expect(tools).toStrictEqual([["codemode"]]);
      expect(prompts).toStrictEqual([
        expect.stringContaining("Bash output safety: never cat an executable"),
      ]);
    });
  });
});
