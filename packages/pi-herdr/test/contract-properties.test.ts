import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom, text } from "@hegeldev/hegel/generators";
import { Effect, Option, Predicate, Schema } from "effect";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { registerHerdr } from "../herdr.ts";
import { MIN_PROTOCOL_VERSION } from "../protocol.ts";
import {
  SAMPLE_AGENT,
  SAMPLE_PANE,
  SAMPLE_READ,
  SAMPLE_TAB,
  SAMPLE_WORKSPACE,
} from "./fake-herdr.ts";
import {
  activeEnvironment,
  assertHegelAsync,
  createFakeHost,
  defaultStubResult,
  requireTool,
  stubTransport,
} from "./property-helpers.ts";
import type { StoredTool } from "./property-helpers.ts";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-_";
const CODEMODE_MAX_READ_BYTES = 512 * 1024;

const EXECUTION_TOOLS = [
  "herdr__pane_run",
  "herdr__pane_send_text",
  "herdr__pane_send_keys",
  "herdr__agent_start",
  "herdr__agent_prompt",
  "herdr__agent_send_keys",
] as const;

type RecordedRequest = {
  readonly method: string;
  readonly params: unknown;
};

const ReadStructuredSchema = Schema.Struct({
  read: Schema.Struct({
    text: Schema.String,
    truncated: Schema.Boolean,
  }),
});

const decodeReadStructured = Schema.decodeUnknownSync(ReadStructuredSchema);

const SnapshotStructuredSchema = Schema.Struct({
  caller: Schema.Struct({
    workspace_id: Schema.NullOr(Schema.String),
    tab_id: Schema.NullOr(Schema.String),
    pane_id: Schema.NullOr(Schema.String),
  }),
  panes: Schema.Array(
    Schema.Struct({
      pane_id: Schema.String,
    }),
  ),
});

const decodeSnapshotStructured = Schema.decodeUnknownSync(SnapshotStructuredSchema);

const PromptWaitParamsSchema = Schema.Struct({
  wait: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        timeout_ms: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
});

const decodePromptWaitParams = Schema.decodeUnknownOption(PromptWaitParamsSchema);

const SplitParamsSchema = Schema.Struct({
  workspace_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  target_pane_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const decodeSplitParams = Schema.decodeUnknownOption(SplitParamsSchema);

const ReadParamsSchema = Schema.Struct({
  format: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  strip_ansi: Schema.optionalKey(Schema.Boolean),
});

const decodeReadParams = Schema.decodeUnknownOption(ReadParamsSchema);

const WorkspaceParamsSchema = Schema.Struct({
  cwd: Schema.optionalKey(Schema.String),
  focus: Schema.optionalKey(Schema.Boolean),
});

const decodeWorkspaceParams = Schema.decodeUnknownOption(WorkspaceParamsSchema);

function approvalGateRequiresConfirmation(annotations: ToolAnnotations): boolean {
  return annotations.destructiveHint !== false || annotations.openWorldHint !== false;
}

async function catchToolFailure(
  tool: StoredTool,
  scratchDir: string,
): Promise<{ readonly isError: boolean; readonly isTypeError: boolean }> {
  try {
    await tool.execute("call-1", {}, undefined, undefined, { cwd: scratchDir });

    return { isError: false, isTypeError: false };
  } catch (error) {
    const isErr = Predicate.isError(error);

    return {
      isError: isErr,
      isTypeError: isErr && error.name === "TypeError",
    };
  }
}

async function checkAgentPromptContract(scratchDir: string, tc: TestCase): Promise<void> {
  const timeoutMs = tc.draw(integers({ minValue: 1000, maxValue: 60_000 }), "timeoutMs");
  const scenario = tc.draw(sampledFrom(["timeout-only", "wait-false-with-until"]), "scenario");
  const recorded: Array<RecordedRequest> = [];

  const host = createFakeHost();
  registerHerdr(host.pi, {
    environment: activeEnvironment(),
    createTransport: () =>
      stubTransport((method, params) => {
        recorded.push({ method, params });

        return Effect.succeed(defaultStubResult(method));
      }),
  });
  host.emit("session_start");

  const tool = requireTool(host.tools, "herdr__agent_prompt");

  if (scenario === "timeout-only") {
    await tool.execute(
      "call-1",
      { target: "w1:p2", text: "hello", timeout_ms: timeoutMs },
      undefined,
      undefined,
      { cwd: scratchDir },
    );
    const parsed = decodePromptWaitParams(recorded.at(-1)?.params);
    assert.strictEqual(Option.isSome(parsed), true);
    assert.strictEqual(Option.getOrUndefined(parsed)?.wait?.timeout_ms, timeoutMs);
  } else {
    await tool.execute(
      "call-2",
      { target: "w1:p2", text: "hello", wait: false, until: ["idle"] },
      undefined,
      undefined,
      { cwd: scratchDir },
    );
    const parsed = decodePromptWaitParams(recorded.at(-1)?.params);
    assert.strictEqual(Option.isSome(parsed), true);
    assert.strictEqual(Option.getOrUndefined(parsed)?.wait ?? null, null);
  }
}

async function checkPaneSplitCrossWorkspace(scratchDir: string, tc: TestCase): Promise<void> {
  const foreignWs = `w-${tc.draw(text({ minSize: 2, maxSize: 10, alphabet: ALPHABET }), "foreignWs")}`;
  const direction = tc.draw(sampledFrom(["right", "down"] as const), "direction");
  const recorded: Array<RecordedRequest> = [];

  const host = createFakeHost();
  registerHerdr(host.pi, {
    environment: activeEnvironment("/tmp/h.sock", {
      caller: { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1" },
    }),
    createTransport: () =>
      stubTransport((method, params) => {
        recorded.push({ method, params });

        return Effect.succeed(defaultStubResult(method));
      }),
  });
  host.emit("session_start");

  const tool = requireTool(host.tools, "herdr__pane_split");
  await tool.execute("call-1", { direction, workspace_id: foreignWs }, undefined, undefined, {
    cwd: scratchDir,
  });

  const parsed = decodeSplitParams(recorded.at(-1)?.params);
  assert.strictEqual(Option.isSome(parsed), true);
  assert.strictEqual(Option.getOrUndefined(parsed)?.workspace_id, foreignWs);
  assert.strictEqual(Option.getOrUndefined(parsed)?.target_pane_id ?? null, null);
}

function checkProtocol22SchemaBounds(tools: Map<string, StoredTool>, tc: TestCase): void {
  const agentStart = requireTool(tools, "herdr__agent_start");
  const paneRead = requireTool(tools, "herdr__pane_read");
  const paneSplit = requireTool(tools, "herdr__pane_split");
  const paneSendKeys = requireTool(tools, "herdr__pane_send_keys");
  const agentWait = requireTool(tools, "herdr__agent_wait");
  const paneWait = requireTool(tools, "herdr__pane_wait_output");

  const lowTimeout = tc.draw(integers({ minValue: 0, maxValue: 3000 }), "lowTimeout");
  const highTimeout = tc.draw(integers({ minValue: 300_001, maxValue: 5_000_000 }), "highTimeout");
  const hugeLines = tc.draw(
    integers({ minValue: 4_294_967_296, maxValue: 9_000_000_000 }),
    "hugeLines",
  );
  const badRatio = tc.draw(sampledFrom([-0.5, 0, 1, 1.5, 99]), "badRatio");

  assert.strictEqual(
    Value.Check(agentStart.parameters, {
      name: "reviewer",
      kind: "codex",
      pane_id: "w1:p1",
      timeout_ms: lowTimeout,
    }),
    false,
  );
  assert.strictEqual(
    Value.Check(agentStart.parameters, {
      name: "reviewer",
      kind: "codex",
      pane_id: "w1:p1",
      timeout_ms: highTimeout,
    }),
    false,
  );
  assert.strictEqual(
    Value.Check(paneRead.parameters, { pane_id: "w1:p1", lines: hugeLines }),
    false,
  );
  assert.strictEqual(
    Value.Check(paneSplit.parameters, { direction: "right", ratio: badRatio }),
    false,
  );
  assert.strictEqual(Value.Check(paneSendKeys.parameters, { pane_id: "w1:p1", keys: [] }), false);
  assert.strictEqual(Value.Check(agentWait.parameters, { target: "w1:p1", until: [] }), false);
  assert.strictEqual(Value.Check(paneWait.parameters, { pane_id: "w1:p1", match: "" }), false);
}

async function assertPaneReadDefaults(
  tools: Map<string, StoredTool>,
  recorded: ReadonlyArray<RecordedRequest>,
  format: "text" | "ansi" | undefined,
): Promise<void> {
  const paneRead = requireTool(tools, "herdr__pane_read");
  const params = format === undefined ? { pane_id: "w1:p1" } : { pane_id: "w1:p1", format };
  await paneRead.execute("call-r", params, undefined, undefined, { cwd: "/work/dir" });

  const expectedFormat = format ?? "text";
  const parsed = decodeReadParams(recorded.at(-1)?.params);
  assert.ok(Option.isSome(parsed));
  assert.strictEqual(parsed.value.format, expectedFormat);
  assert.strictEqual(parsed.value.source, "recent_unwrapped");
  assert.strictEqual(parsed.value.strip_ansi, expectedFormat === "text");
}

async function assertWorkspaceAndRunDefaults(
  tools: Map<string, StoredTool>,
  recorded: ReadonlyArray<RecordedRequest>,
): Promise<void> {
  const wsCreate = requireTool(tools, "herdr__workspace_create");
  await wsCreate.execute("call-w", { label: "ws" }, undefined, undefined, { cwd: "/work/dir" });
  const wsParsed = decodeWorkspaceParams(recorded.at(-1)?.params);
  assert.ok(Option.isSome(wsParsed));
  assert.strictEqual(wsParsed.value.cwd, "/work/dir");
  assert.strictEqual(wsParsed.value.focus, false);

  const paneRun = requireTool(tools, "herdr__pane_run");
  await paneRun.execute("call-p", { pane_id: "w1:p1", command: "echo hi" }, undefined, undefined, {
    cwd: "/work/dir",
  });
  assert.strictEqual(recorded.at(-1)?.method, "pane.send_input");
  assert.deepStrictEqual(recorded.at(-1)?.params, {
    pane_id: "w1:p1",
    text: "echo hi",
    keys: ["enter"],
  });
}

async function checkReadAndRunDefaults(tc: TestCase): Promise<void> {
  const format = tc.draw(sampledFrom([undefined, "text", "ansi"] as const), "format");
  const recorded: Array<RecordedRequest> = [];
  const host = createFakeHost();

  registerHerdr(host.pi, {
    environment: activeEnvironment(),
    createTransport: () =>
      stubTransport((method, params) => {
        recorded.push({ method, params });

        return Effect.succeed(defaultStubResult(method));
      }),
  });
  host.emit("session_start");

  await assertPaneReadDefaults(host.tools, recorded, format);
  await assertWorkspaceAndRunDefaults(host.tools, recorded);
}

async function checkMatchedLineOutputBounds(scratchDir: string, tc: TestCase): Promise<void> {
  const huge = tc.draw(booleans(), "huge");
  const matchedLine = huge ? "x".repeat(DEFAULT_MAX_BYTES + 20_000) : "";

  const host = createFakeHost();
  registerHerdr(host.pi, {
    environment: activeEnvironment(),
    createTransport: () =>
      stubTransport(() =>
        Effect.succeed({
          type: "output_matched",
          pane_id: "w1:p1",
          revision: 6,
          matched_line: matchedLine,
          read: SAMPLE_READ,
        }),
      ),
  });
  host.emit("session_start");

  const result = await requireTool(host.tools, "herdr__pane_wait_output").execute(
    "call-1",
    { pane_id: "w1:p1", match: "x" },
    undefined,
    undefined,
    { cwd: scratchDir },
  );

  const textOut = result.content[0]?.text ?? "";
  assert.strictEqual(textOut.length > 0, true);
  assert.strictEqual(Buffer.byteLength(textOut, "utf8") <= DEFAULT_MAX_BYTES + 256, true);
}

describe("pi-herdr contract properties", () => {
  let scratchDir: string;

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), "pi-herdr-contract-"));
  });

  afterAll(() => {
    rmSync(scratchDir, { recursive: true, force: true });
  });

  test("failure-cause-preservation: null-prototype defect in transport formats cleanly without TypeError", async () => {
    const host = createFakeHost();
    registerHerdr(host.pi, {
      environment: activeEnvironment(),
      createTransport: () => ({
        request: () => Effect.die(Object.create(null)),
      }),
    });
    host.emit("session_start");

    const snapshotTool = requireTool(host.tools, "herdr__snapshot");
    const outcome = await catchToolFailure(snapshotTool, scratchDir);

    expect(outcome.isError).toBe(true);
    expect(outcome.isTypeError).toBe(false);
  }, 10_000);

  test(
    "herdr-parameter-contract-fidelity: herdr__agent_prompt honors timeout_ms and does not override explicit wait: false with until",
    async () => {
      await assertHegelAsync(propertySettings(80), async (tc) => {
        await checkAgentPromptContract(scratchDir, tc);
      });
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-parameter-contract-fidelity: herdr__pane_split with explicit foreign workspace_id does not send caller.pane_id from another workspace",
    async () => {
      await assertHegelAsync(propertySettings(80), async (tc) => {
        await checkPaneSplitCrossWorkspace(scratchDir, tc);
      });
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-parameter-contract-fidelity: TypeBox parameter schemas enforce protocol-22 bounds (agent_start timeout, uint32 lines, ratio, non-empty keys/until/match)",
    () => {
      const host = createFakeHost();
      registerHerdr(host.pi, {
        environment: activeEnvironment(),
        createTransport: () => stubTransport((method) => Effect.succeed(defaultStubResult(method))),
      });

      assertHegel(propertySettings(120), (tc) => {
        checkProtocol22SchemaBounds(host.tools, tc);
      });
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-parameter-contract-fidelity: read defaults, cwd defaulting, and pane_run translation hold",
    async () => {
      await assertHegelAsync(propertySettings(80), checkReadAndRunDefaults);
    },
    propertyTimeout(10_000),
  );

  test(
    "herdr-schema-parity-and-output-contract: herdr__pane_wait_output truncates huge matched_line and emits non-empty text for empty matched_line",
    async () => {
      await assertHegelAsync(propertySettings(30), async (tc) => {
        await checkMatchedLineOutputBounds(scratchDir, tc);
      });
    },
    propertyTimeout(10_000),
  );

  test.each([
    [
      "preserves AgentInfo when server returns agent_info",
      { type: "agent_info", agent: SAMPLE_AGENT },
      { ok: true, agent: SAMPLE_AGENT },
      "reviewer",
    ],
    ["accepts a bare acknowledgement", { type: "ok" }, { ok: true }, "w1:p2"],
  ] as const)(
    "herdr-schema-parity-and-output-contract: herdr__agent_focus %s",
    async (_case, reply, expected, label) => {
      const host = createFakeHost();
      registerHerdr(host.pi, {
        environment: activeEnvironment(),
        createTransport: () => stubTransport(() => Effect.succeed(reply)),
      });
      host.emit("session_start");

      const result = await requireTool(host.tools, "herdr__agent_focus").execute(
        "call-1",
        { target: "w1:p2" },
        undefined,
        undefined,
        { cwd: scratchDir },
      );

      expect(result.structuredContent).toStrictEqual(expected);
      expect(result.content[0]?.text).toBe(`Focused agent ${label}`);
    },
    10_000,
  );

  test("herdr-structured-output-codemode-budget: herdr__pane_read preserves >50 KiB up to 512 KiB and caps >512 KiB with truncated: true", async () => {
    const mediumText = "line-payload\n".repeat(10_000);
    const oversizedText = "line-payload\n".repeat(60_000);
    let currentText = mediumText;

    const host = createFakeHost();
    registerHerdr(host.pi, {
      environment: activeEnvironment(),
      createTransport: () =>
        stubTransport(() =>
          Effect.succeed({
            type: "pane_read",
            read: {
              ...SAMPLE_READ,
              text: currentText,
              truncated: false,
            },
          }),
        ),
    });
    host.emit("session_start");

    const tool = requireTool(host.tools, "herdr__pane_read");
    const mediumRes = await tool.execute("call-1", { pane_id: "w1:p1" }, undefined, undefined, {
      cwd: scratchDir,
    });
    const mediumData = decodeReadStructured(mediumRes.structuredContent);

    expect(Buffer.byteLength(mediumData.read.text, "utf8")).toBeGreaterThan(DEFAULT_MAX_BYTES);
    expect(mediumData.read.text).toBe(mediumText);
    expect(mediumData.read.truncated).toBe(false);

    currentText = oversizedText;
    const cappedRes = await tool.execute("call-2", { pane_id: "w1:p1" }, undefined, undefined, {
      cwd: scratchDir,
    });
    const cappedData = decodeReadStructured(cappedRes.structuredContent);

    expect(Buffer.byteLength(cappedData.read.text, "utf8")).toBeLessThanOrEqual(
      CODEMODE_MAX_READ_BYTES,
    );
    expect(cappedData.read.truncated).toBe(true);
  }, 10_000);

  test(
    "shell-execution-annotation-safety: all 6 shell/PTY/agent execution tools require confirmation under Pi approval predicate",
    () => {
      const host = createFakeHost();
      registerHerdr(host.pi, {
        environment: activeEnvironment(),
        createTransport: () => stubTransport((method) => Effect.succeed(defaultStubResult(method))),
      });

      assertHegel(propertySettings(60), (tc) => {
        const toolName = tc.draw(sampledFrom(EXECUTION_TOOLS), "toolName");
        const tool = requireTool(host.tools, toolName);

        assert.strictEqual(approvalGateRequiresConfirmation(tool.annotations), true);
      });
    },
    propertyTimeout(10_000),
  );

  test("caller-context-and-focus-isolation: herdr__snapshot reconciles stale caller after pane.move to null caller fields", async () => {
    const host = createFakeHost();
    registerHerdr(host.pi, {
      environment: activeEnvironment("/tmp/h.sock", {
        caller: { workspace_id: "w1", tab_id: "w1:t1", pane_id: "w1:p1" },
      }),
      createTransport: () =>
        stubTransport(() =>
          Effect.succeed({
            type: "session_snapshot",
            snapshot: {
              version: "0.9.5",
              protocol: MIN_PROTOCOL_VERSION,
              focused_workspace_id: "w2",
              focused_tab_id: "w2:t1",
              focused_pane_id: "w2:p1",
              workspaces: [{ ...SAMPLE_WORKSPACE, workspace_id: "w2", number: 2 }],
              tabs: [{ ...SAMPLE_TAB, tab_id: "w2:t1", workspace_id: "w2" }],
              panes: [{ ...SAMPLE_PANE, pane_id: "w2:p1", workspace_id: "w2", tab_id: "w2:t1" }],
              layouts: [
                {
                  workspace_id: "w2",
                  tab_id: "w2:t1",
                  zoomed: false,
                  area: { x: 0, y: 0, width: 160, height: 48 },
                  focused_pane_id: "w2:p1",
                  panes: [
                    {
                      pane_id: "w2:p1",
                      focused: true,
                      rect: { x: 0, y: 0, width: 160, height: 48 },
                    },
                  ],
                  splits: [],
                },
              ],
              agents: [],
            },
          }),
        ),
    });
    host.emit("session_start");

    const result = await requireTool(host.tools, "herdr__snapshot").execute(
      "call-1",
      {},
      undefined,
      undefined,
      { cwd: scratchDir },
    );
    const snap = decodeSnapshotStructured(result.structuredContent);

    expect(snap.caller).toStrictEqual({
      workspace_id: null,
      tab_id: null,
      pane_id: null,
    });
  }, 10_000);
});
