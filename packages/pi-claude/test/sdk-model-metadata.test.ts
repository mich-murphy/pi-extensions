import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, expect, test } from "vitest";
import { models } from "../models";
import { assertModelMetadata } from "./sdk-model-metadata";

function catalog(version = "5-6"): Array<ModelInfo> {
  return models.map((entry) => ({
    value: entry.sdkModel,
    resolvedModel: `claude-${entry.sdkModel}-${version}`,
    displayName: entry.name,
    description: "Metadata contract fixture",
    supportsAdaptiveThinking: true,
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  }));
}

function rowAt(rows: Array<ModelInfo>, index: number): ModelInfo {
  const row = rows.at(index);
  assert(row !== undefined, "missing fixture row");

  return row;
}

describe("advertised SDK model metadata", () => {
  test("accepts any version within each family and returns undated resolved ids", () => {
    const rows = catalog("6-0");
    rowAt(rows, 0).resolvedModel = "claude-sonnet-5-7-20270115";
    rowAt(rows, 2).resolvedModel = "claude-fable-5-3";
    rowAt(rows, 3).resolvedModel = "claude-haiku-5-5";

    const resolved = assertModelMetadata(rows);

    expect(Object.fromEntries(resolved)).toStrictEqual({
      sonnet: "claude-sonnet-5-7",
      opus: "claude-opus-6-0",
      fable: "claude-fable-5-3",
      haiku: "claude-haiku-5-5",
    });
  });

  test("rejects a missing advertised family alias", () => {
    for (let index = 0; index < models.length; index++) {
      expect(() => {
        assertModelMetadata(catalog().filter((_, row) => row !== index));
      }).toThrow("missing model metadata");
    }
  });

  test("rejects an alias that resolves to a different family", () => {
    const rows = catalog();
    rowAt(rows, 0).resolvedModel = "claude-opus-5-6";
    expect(() => {
      assertModelMetadata(rows);
    }).toThrow("metadata resolution");

    const fableSwap = catalog();
    rowAt(fableSwap, 2).resolvedModel = "claude-sonnet-5-6";
    expect(() => {
      assertModelMetadata(fableSwap);
    }).toThrow("metadata resolution");
  });

  test("rejects missing, empty, unresolved-alias, or unrecognized resolutions", () => {
    const missing = catalog();
    delete rowAt(missing, 0).resolvedModel;
    expect(() => {
      assertModelMetadata(missing);
    }).toThrow("missing resolution");

    const empty = catalog();
    rowAt(empty, 0).resolvedModel = "   ";
    expect(() => {
      assertModelMetadata(empty);
    }).toThrow("missing resolution");

    for (const bad of ["sonnet", "claude-sonnet", "claude-other-5-6"]) {
      const rows = catalog();
      rowAt(rows, 0).resolvedModel = bad;
      expect(() => {
        assertModelMetadata(rows);
      }).toThrow("metadata resolution");
    }
  });

  test("does not mask a missing or wrong-family alias row with another row", () => {
    const rows = catalog();
    rows.push({ ...rowAt(rows, 0), value: "default" });
    rowAt(rows, 0).resolvedModel = "claude-opus-5-6";
    expect(() => {
      assertModelMetadata(rows);
    }).toThrow("metadata resolution");

    rows.shift();
    expect(() => {
      assertModelMetadata(rows);
    }).toThrow("missing model metadata for sonnet");
  });

  test("rejects absent or changed native thinking capabilities", () => {
    for (const field of [
      "supportsAdaptiveThinking",
      "supportsEffort",
      "supportedEffortLevels",
    ] as const) {
      const rows = catalog();
      Object.assign(rowAt(rows, 2), { [field]: undefined });
      expect(() => {
        assertModelMetadata(rows);
      }).toThrow("native thinking metadata");
    }

    const narrowed = catalog();
    rowAt(narrowed, 2).supportedEffortLevels = ["low", "medium", "high"];
    expect(() => {
      assertModelMetadata(narrowed);
    }).toThrow("native thinking metadata");

    const noAdaptive = catalog();
    rowAt(noAdaptive, 3).supportsAdaptiveThinking = false;
    expect(() => {
      assertModelMetadata(noAdaptive);
    }).toThrow("native thinking metadata");
  });
});
