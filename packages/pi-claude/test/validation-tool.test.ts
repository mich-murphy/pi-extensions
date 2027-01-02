import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { assert, describe, expect, test } from "vitest";
import { blockValidationRecovery, validationRecoveryTool } from "../validation-recovery";
import { withOfflineSession } from "./support/session";
import { withWorkspace } from "./support/workspace";

const reserved = "pi_claude_sdk_validation_error";

describe("Reserved validation recovery tool", () => {
  test("keeps the recovery sentinel callable by Pi but hidden from model declarations", () => {
    const loadout: ToolLoadout = {
      declared: [],
      callable: [],
      registered: [],
      getExposure: () => "model-only",
      getNamespace: () => undefined,
      getPromptGuidelines: () => [],
    };
    expect(validationRecoveryTool.name).toBe(reserved);
    expect(validationRecoveryTool.label).toMatch(/rejected.*tool call/iu);
    expect(validationRecoveryTool.description).toMatch(/do not call.*fix the rejected call/iu);
    expect(validationRecoveryTool.exposure).toBe("model-only");
    expect(validationRecoveryTool.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(validationRecoveryTool.prepareLoadout?.(loadout)?.hiddenDeclarations).toStrictEqual([
      reserved,
    ]);
  });

  test.each([
    [{ error: "invalid_tool_input" }, true],
    [{ error: "unexpected_sdk_tool" }, true],
    [{ error: "uncaptured_tool_batch" }, true],
    [{ error: "sdk_input_rejected" }, true],
    [{ error: "printed_tool_call" }, true],
    [{ error: "unknown" }, false],
    [{ error: 0 }, false],
    [{}, false],
  ] as const)("validates %j against the parameters declared to Pi", (input, accepted) => {
    expect(Check(validationRecoveryTool.parameters, input)).toBe(accepted);
  });

  test.each([
    [{ error: "printed_tool_call" }, { error: "printed_tool_call" }, /printed.*nothing ran/iu],
    [
      { error: "sdk_input_rejected" },
      { error: "sdk_input_rejected" },
      /valid JSON.*matches its schema/iu,
    ],
    [{ error: "arbitrary private text" }, undefined, /parameters do not match its schema/iu],
    [{}, undefined, /parameters do not match its schema/iu],
  ] as const)(
    "fails closed if Pi executes the sentinel for %j",
    async (input, decoded, guidance) => {
      const blocked = blockValidationRecovery(reserved, decoded);
      assert(blocked?.reason !== undefined);
      const reason = blocked.reason;
      await withWorkspace(async (workspace) => {
        await withOfflineSession(
          workspace,
          {
            streamSimple: () => {
              throw new Error("Recovery must not request a model");
            },
          },
          async (session) => {
            const id = "rejected-call";
            const ctx = session.extensionRunner.createToolContext(id, undefined);
            const execution = validationRecoveryTool.execute(id, input, undefined, undefined, ctx);
            await expect(execution).rejects.toThrow(guidance);
            await expect(execution).rejects.toThrow(reason);
          },
        );
      });
    },
  );
});
