import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { withCheckedWorkspace } from "./native-workspace.native";
import { readInstalledSdk } from "./release-contract";
import { readDiagnosticRows } from "./support/diagnostics";
import { runOffline } from "./support/process.native";

const jiti = fileURLToPath(new URL("../../../node_modules/jiti/lib/jiti-cli.mjs", import.meta.url));
const driver = fileURLToPath(new URL("./native-registration-driver.native.ts", import.meta.url));

const launch = z.object({
  pid: z.int().positive(),
  argv: z.array(z.string()),
  env: z.record(z.string(), z.string().nullable()),
});
const control = z.object({
  type: z.literal("control_request"),
  request: z.looseObject({ subtype: z.string() }),
});
const user = z.object({
  type: z.literal("user"),
  message: z.object({ content: z.array(z.object({ cache_control: z.json().optional() })) }),
});
const wire = z.array(z.union([launch, control, user]));

function invocations(rows: z.infer<typeof wire>) {
  const calls: Array<{
    launch: z.infer<typeof launch>;
    frames: Array<z.infer<typeof control> | z.infer<typeof user>>;
  }> = [];
  for (const row of rows) {
    if ("argv" in row) {
      calls.push({ launch: row, frames: [] });
    } else {
      const call = calls.at(-1);
      assert(call);
      call.frames.push(row);
    }
  }
  return calls;
}

function assertWire(calls: ReturnType<typeof invocations>, config: string) {
  const idle = ["initialize", "get_usage"];
  const generation = ["initialize", "user"];
  expect(
    calls.map(({ launch: { argv }, frames }) =>
      argv.includes("--version")
        ? argv
        : frames.map((frame) => (frame.type === "user" ? "user" : frame.request.subtype)),
    ),
  ).toStrictEqual([
    idle,
    idle,
    generation,
    idle,
    generation,
    ["--version"],
    ["--version"],
    ["--version"],
    generation,
    idle,
    idle,
    idle,
    generation,
    idle,
    generation,
    idle,
  ]);
  const queries = calls.filter(({ launch: { argv } }) => !argv.includes("--version"));
  for (const {
    launch: { argv, env },
  } of queries) {
    expect(argv).toStrictEqual(
      expect.arrayContaining([
        "--tools=",
        "--setting-sources=",
        "--strict-mcp-config",
        "--no-session-persistence",
      ]),
    );
    expect({
      alternateEndpointRemoved: env.ANTHROPIC_BASE_URL === null,
      apiKeyRemoved: env.ANTHROPIC_API_KEY === null,
      authTokenRemoved: env.ANTHROPIC_AUTH_TOKEN === null,
      bedrockRemoved: env.CLAUDE_CODE_USE_BEDROCK === null,
      foundryRemoved: env.CLAUDE_CODE_USE_FOUNDRY === null,
      vertexRemoved: env.CLAUDE_CODE_USE_VERTEX === null,
      markerPreserved: env.PI_NATIVE_MARKER === "independent-marker",
      oauthPreserved: env.CLAUDE_CODE_OAUTH_TOKEN === "synthetic-subscription-oauth",
      configPreserved: env.CLAUDE_CONFIG_DIR === config,
      cliCacheEnabled: env.DISABLE_PROMPT_CACHING === "0",
    }).toStrictEqual({
      alternateEndpointRemoved: true,
      apiKeyRemoved: true,
      authTokenRemoved: true,
      bedrockRemoved: true,
      foundryRemoved: true,
      vertexRemoved: true,
      markerPreserved: true,
      oauthPreserved: true,
      configPreserved: true,
      cliCacheEnabled: true,
    });
  }
  for (const { frames } of queries.filter(
    ({ frames: queryFrames }) => queryFrames.at(-1)?.type === "control_request",
  )) {
    expect(frames[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "initialize", systemPrompt: [""], skills: [] },
    });
  }
  expect(calls[5]?.frames).toStrictEqual([]);
  expect(calls[12]?.launch.argv).toContain("--model=claude-sonnet-5-6");
  expect(
    queries.map(({ launch: { env } }) => [env.PI_CLAUDE_CLI_CACHE, env.PI_CLAUDE_SDK_CLI_CACHE]),
  ).toStrictEqual([...Array.from({ length: 11 }, () => ["1", null]), [null, "1"], [null, "1"]]);
  expect(
    queries.flatMap(({ frames }) =>
      frames.flatMap((frame) =>
        frame.type === "user" ? [frame.message.content.map((block) => block.cache_control)] : [],
      ),
    ),
  ).toStrictEqual(
    Array.from({ length: 5 }, () => [
      { type: "ephemeral", ttl: "1h" },
      { type: "ephemeral", ttl: "1h" },
      undefined,
    ]),
  );
}

async function assertExited(log: string) {
  const rows = await readDiagnosticRows(log).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  const calls = invocations(wire.parse(rows));
  for (const {
    launch: { pid },
  } of calls) {
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  }
  return calls;
}

describe("The registered Claude provider and command", () => {
  test("routes subscription turns, applies model-scoped limits, and manages idle usage across quit", async () => {
    await withCheckedWorkspace(async (ws) => {
      const executable = join(ws.root, "claude-fixture");
      const diagnostics = join(ws.root, "registered-cache.jsonl");
      const finished = runOffline(ws, process.execPath, [jiti, driver], {
        env: {
          PI_CLAUDE_PATH: executable,
          LANG: "en_US.UTF-8",
          TZ: "UTC",
          ANTHROPIC_BASE_URL: "https://alternate.invalid",
          ANTHROPIC_API_KEY: "fake-api-key",
          ANTHROPIC_AUTH_TOKEN: "fake-auth-token",
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLAUDE_CODE_USE_VERTEX: "1",
          CLAUDE_CODE_USE_FOUNDRY: "1",
          PI_NATIVE_MARKER: "independent-marker",
          CLAUDE_CODE_OAUTH_TOKEN: "synthetic-subscription-oauth",
          PI_CLAUDE_ALLOW_EXTRA_USAGE: "0",
          PI_CLAUDE_CLI_CACHE: "1",
          DISABLE_PROMPT_CACHING: "0",
          PI_CLAUDE_CACHE_DIAGNOSTICS_FILE: diagnostics,
        },
      });
      let calls: ReturnType<typeof invocations> = [];
      const result = await finished.finally(async () => {
        calls = await assertExited(join(ws.root, "claude-fixture.jsonl"));
      });
      assert.equal(result.code, 0, result.stderr);
      expect(result.signal).toBeNull();
      const sdk = await readInstalledSdk();
      expect(`${result.stdout}${result.stderr}`).not.toMatch(
        /synthetic-subscription-oauth|private-version-/u,
      );
      const report = z.looseObject({ probeMs: z.number() }).parse(JSON.parse(result.stdout));
      const { probeMs, ...observations } = report;
      const allowedNotice = [
        {
          level: "warning",
          text: "Extra Usage allowed: turns continue at pay-as-you-go rates when the plan limit is hit, if your organisation permits it. `/claude extra-usage off` stops them.",
        },
      ];
      const refusedTurn = [
        {
          type: "error",
          reason: "error",
          content: [],
          error:
            "Plan limit reached. Stopped to avoid Extra Usage: run /claude extra-usage on and send a message to continue now.",
        },
      ];
      const modelStatus = [
        "",
        "Models:",
        "  claude-sonnet-5-6 → sonnet → not observed yet",
        "  claude-opus-5-6 → opus → claude-opus-4-6",
        "  claude-fable-5-2 → fable → not observed yet",
        "  claude-haiku-5-5 → haiku → not observed yet",
      ];
      expect(observations).toStrictEqual({
        usage: [
          {
            level: "info",
            text: "Current session: 87.5% remaining, resets Jan 1, 2030, 12:00 AM\nExtra usage: disabled",
          },
        ],
        blocked: refusedTurn,
        switchNotice: allowedNotice,
        allowed: [
          { type: "done", reason: "stop", content: [{ type: "text", text: "spawn-fixture-ok" }] },
        ],
        status: [
          {
            level: "warning",
            text: [
              `Agent SDK: ${sdk.version}`,
              `Claude Code path: ${executable}`,
              "Installed Claude Code: 2.1.200 (minimum 2.1.317)",
              `Claude Code expected by the Agent SDK: ${sdk.claudeCodeVersion}`,
              "Claude Code is too old: run `claude update`.",
              "The Agent SDK bundle is not older than the installed Claude Code.",
              ...modelStatus,
            ].join("\n"),
          },
        ],
        newer: [
          {
            level: "warning",
            text: [
              `Agent SDK: ${sdk.version}`,
              `Claude Code path: ${executable}`,
              "Installed Claude Code: 99.0.0 (minimum 2.1.317)",
              `Claude Code expected by the Agent SDK: ${sdk.claudeCodeVersion}`,
              "The installed Claude Code is newer. Update the pinned Agent SDK and npmDepsHash.",
              ...modelStatus,
            ].join("\n"),
          },
        ],
        timeout: [
          {
            level: "error",
            text: "`claude --version` did not answer within 3s. Check that `claude` starts.",
          },
        ],
        seededOn: {
          initial: allowedNotice,
          switchNotice: [
            {
              level: "info",
              text: "Extra Usage blocked: turns stop when the plan limit is hit. `/claude extra-usage on` allows them.",
            },
          ],
          blocked: refusedTurn,
        },
        limited: [
          {
            type: "error",
            reason: "error",
            content: [],
            error: "Claude usage or billing limit reached; `/claude usage` shows your limits.",
          },
        ],
        familyScoped: {
          blocked: [
            {
              type: "error",
              reason: "error",
              content: [],
              error: "Claude usage or billing limit reached; `/claude usage` shows your limits.",
            },
          ],
          allowed: [
            {
              type: "done",
              reason: "stop",
              content: [{ type: "text", text: "sonnet-within-plan" }],
            },
          ],
        },
        afterQuit: [],
        events: [
          { channel: "usage-limit", data: { provider: "claude", resetsAt: 1_792_548_000_000 } },
          { channel: "usage-limit", data: { provider: "claude", resetsAt: Date.UTC(2030, 0, 1) } },
        ],
      });
      expect(probeMs).toBeGreaterThanOrEqual(2950);
      expect(probeMs).toBeLessThan(3500);
      assertWire(calls, join(ws.home, "isolated-account"));
      const { mode } = await stat(diagnostics);
      expect(mode & 0o777).toBe(0o600);
      await expect(readFile(diagnostics, "utf8")).resolves.not.toMatch(
        /private-registered-|synthetic-subscription-oauth/u,
      );
      const rows = await readDiagnosticRows(diagnostics);
      expect(rows).toMatchObject([
        { type: "request", turn: 1, ttl: "1h", breakpoints: [0, 1] },
        { type: "query", turn: 1, query: { outcome: "failed" } },
        { type: "request", turn: 2, ttl: "1h", breakpoints: [0, 1] },
        {
          type: "usage",
          turn: 2,
          input: 8,
          minimumCacheableTokens: 4096,
          query: { outcome: "completed" },
        },
        { type: "request", turn: 3, ttl: "1h", breakpoints: [0, 1] },
        { type: "query", turn: 3, query: { outcome: "failed" } },
        { type: "request", turn: 4, model: "claude/claude-sonnet-5-6" },
        { type: "query", turn: 4, query: { outcome: "completed" } },
      ]);
    });
  }, 22_000);
});
