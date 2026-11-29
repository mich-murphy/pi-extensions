import { describe, expect, test } from "vitest";
import { ProtocolError } from "../protocol/json.js";
import { validateFrame } from "../protocol/wire.js";

const rid = "1".repeat(32);
describe("in-process frames keep the encoded body scan", () => {
  const controls = {
    v: 2,
    op: "send",
    rid,
    to: { machineId: "beta", sessionId: "b", runtimeNonce: "b".repeat(32) },
    scopeId: "team",
    budgetMs: 15_000,
    message: {
      id: "2".repeat(32),
      kind: "request",
      format: "text",
      content: "\u0001".repeat(6000),
    },
  };

  test("validateFrame rejects control content whose encoded body exceeds the limit", () => {
    expect(() => validateFrame(controls, "local-client")).toThrow(ProtocolError);
  });
});
