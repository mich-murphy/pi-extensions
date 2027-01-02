import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, describe, expect, test } from "vitest";
import { readInstalledSdk } from "./release-contract";
import { withClaudeHost } from "./support/host";
import { withWorkspace } from "./support/workspace";

describe("Claude extension registration metadata", () => {
  test("advertises supported commands and registers the namespaced subscription provider and recovery tool", async () => {
    await withWorkspace(async (workspace) => {
      await withClaudeHost(workspace, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        expect(command.description).toMatch(/SDK versions.*subscription usage.*extra-usage/iu);
        const provider = host.providers.get("claude");
        assert(provider);
        expect(provider.name).toMatch(/Claude subscription.*Agent SDK/iu);
        expect(provider.apiKey).toBe("claude-managed-auth");
        expect(host.toolNames).toContain("pi_claude_sdk_validation_error");
      });
    });
  });

  test("shows an informational status when the installed Claude matches the SDK", async () => {
    const sdk = await readInstalledSdk();
    await withWorkspace(async (workspace) => {
      const executable = join(workspace.cwd, "claude");
      await writeFile(
        executable,
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(sdk.claudeCodeVersion)});\n`,
        { mode: 0o700 },
      );
      process.env.PI_CLAUDE_PATH = executable;
      await withClaudeHost(workspace, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        await command.handler("status", host.ctx);
        expect(host.notices).toHaveLength(1);
        expect(host.notices[0]?.level).toBe("info");
        expect(host.notices[0]?.text).toContain(sdk.claudeCodeVersion);
        expect(host.notices[0]?.text).toContain("not older than the installed Claude Code");
      });
    });
  });

  test.each([
    ["2.1.316", "Claude Code is too old"],
    ["9999.0.0", "The installed Claude Code is newer"],
  ])("warns about installed Claude %s", async (version, message) => {
    await withWorkspace(async (workspace) => {
      const executable = join(workspace.cwd, "claude");
      await writeFile(
        executable,
        `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(version)});\n`,
        { mode: 0o700 },
      );
      process.env.PI_CLAUDE_PATH = executable;
      await withClaudeHost(workspace, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        await command.handler("status", host.ctx);
        expect(host.notices).toHaveLength(1);
        expect(host.notices[0]?.level).toBe("warning");
        expect(host.notices[0]?.text).toContain(message);
      });
    });
  });

  test("reports a usage startup failure instead of status when no Claude executable is available", async () => {
    await withWorkspace(async (workspace) => {
      await withClaudeHost(workspace, async (host) => {
        const command = host.commands.get("claude");
        assert(command);
        await command.handler("usage", host.ctx);
        expect(host.notices).toStrictEqual([
          { level: "error", text: "Could not start a Claude session to read usage." },
        ]);
      });
    });
  });

  test("does not decode the recovery schema for another tool", async () => {
    await withWorkspace(async (workspace) => {
      await withClaudeHost(workspace, async (host) => {
        const input = {
          get error(): string {
            throw new Error("non-recovery arguments must not be inspected");
          },
        };
        expect(
          host.fire("tool_call", {
            type: "tool_call",
            toolName: "other_tool",
            toolCallId: "fixture",
            input,
          }),
        ).toBeUndefined();
      });
    });
  });
});
