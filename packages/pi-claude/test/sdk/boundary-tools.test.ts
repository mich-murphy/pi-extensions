import { Option } from "effect";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import { createDeferredPiTools } from "../../sdk/deferred-tools";
import { compileToolCatalog } from "../../sdk/tool-catalog";
import { blockValidationRecovery, decodeValidationInput } from "../../validation-recovery";
import { advertisedTools } from "../mcp-server-helper";

const reserved = "pi_claude_sdk_validation_error";
const invalid =
  "The tool did not run: its parameters do not match its schema. Call the declared mcp__pi__ tool again with valid parameters. Do not call pi_claude_sdk_validation_error.";
const probe = {
  name: "probe",
  description: "Probe fixture",
  parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
};

function boundedSchema(length: number) {
  const base = {
    type: "object",
    properties: { url: { type: "string", format: "uri" } },
    description: "",
  };
  return { ...base, description: "x".repeat(length - JSON.stringify(base).length) };
}

describe("deferred tool contracts", () => {
  test.each([
    ["invalid_tool_input", invalid],
    [
      "sdk_input_rejected",
      "The tool did not run: Claude Code rejected its input, possibly as invalid JSON. Call a declared mcp__pi__ tool again with valid JSON that matches its schema.",
    ],
    [
      "uncaptured_tool_batch",
      "The tool did not run: Claude Code handled the call without passing it to Pi. Call the declared mcp__pi__ tool again.",
    ],
    [
      "unexpected_sdk_tool",
      "That tool is not available, so it did not run. Call only a declared mcp__pi__ tool, with parameters that match its schema.",
    ],
    [
      "printed_tool_call",
      "Your last reply printed a tool call as text, so nothing ran. Call the declared mcp__pi__ tool directly instead of writing a <call> tag or JSON.",
    ],
    ["private-invalid-reason", invalid],
    [undefined, invalid],
  ])("blocks the reserved tool with fixed text for %s", (error, reason) => {
    const input = Option.getOrUndefined(
      decodeValidationInput({ error, private: "private argument" }),
    );
    expect(blockValidationRecovery(reserved, input)).toStrictEqual({ block: true, reason });
  });

  test("does not intercept an ordinary Pi tool", () => {
    expect(blockValidationRecovery("probe", { error: "invalid_tool_input" })).toBeUndefined();
  });

  test("returns only fixed failure text when the SDK enters the fallback", async () => {
    const [tool] = createDeferredPiTools(compileToolCatalog([probe]));
    assert(tool);
    await expect(tool.handler()).resolves.toStrictEqual({
      content: [
        { type: "text", text: "The tool did not run: Claude Code did not pass this call to Pi." },
      ],
      isError: true,
    });
  });

  test("lists reserved JavaScript names as distinct aliases beside an unchanged probe", async () => {
    const names = ["__proto__", "constructor", "toString"];
    const declarations = [probe, ...names.map((name) => ({ ...probe, name }))];
    const catalog = compileToolCatalog(declarations);
    const advertised = await advertisedTools(catalog);
    const listedNames = advertised.map(({ name }) => name);
    expect(listedNames).toStrictEqual(
      compileToolCatalog(declarations).map(({ mcpName }) => mcpName),
    );
    expect(listedNames[0]).toBe("probe");
    expect(new Set(listedNames).size).toBe(4);
    for (const alias of listedNames.slice(1)) {
      expect(alias).toMatch(/^pi_[a-z0-9_]+$/u);
    }
    expect(advertised.map(({ inputSchema }) => inputSchema)).toMatchObject(
      declarations.map(() => ({
        type: "object",
        required: ["value"],
        properties: { value: { type: "string" } },
        additionalProperties: false,
      })),
    );
  });

  test.each([
    [4000, ""],
    [4001, "…[truncated]"],
  ])("limits only the degraded schema description at %i characters", (length, suffix) => {
    const parameters = boundedSchema(length);
    const catalog = compileToolCatalog([
      { ...probe, name: `bounded_${length}`, parameters },
      probe,
    ]);
    const [degraded, healthy] = createDeferredPiTools(catalog);
    expect(degraded?.description).toBe(
      `Probe fixture\nParameters (JSON Schema): ${JSON.stringify(parameters).slice(0, 4000)}${suffix}`,
    );
    expect(degraded?.inputSchema.safeParse({ extra: ["free input", 1] }).success).toBe(true);
    expect(healthy?.description).toBe("Probe fixture");
    expect(healthy?.inputSchema.safeParse({ extra: ["free input", 1] }).success).toBe(false);
  });
});
