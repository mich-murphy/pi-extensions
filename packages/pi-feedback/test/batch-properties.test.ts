import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { isParallelBatch, isReadOnlyTool } from "../batch.ts";
import type { ToolSource } from "../owner.ts";

const mentions = [
  "file",
  "directory",
  "shallow directory",
  "sibling",
  "longer name",
  "self",
] as const;
const peers = ["builtin reader", "annotated reader", "extension writer", "unknown writer"] as const;
const sources: Record<(typeof peers)[number], ToolSource | undefined> = {
  "builtin reader": { name: "read", sourceInfo: { path: "builtin:read", source: "builtin" } },
  "annotated reader": {
    name: "probe",
    sourceInfo: { path: "/probe.ts", source: "local" },
    annotations: { readOnlyHint: true },
  },
  "extension writer": { name: "read", sourceInfo: { path: "/edit.ts", source: "local" } },
  "unknown writer": undefined,
};

const batchCases = ["args-only", "ordinary failure", ...mentions, ...peers] as const;

function drawBatch(tc: TestCase) {
  const mention = tc.draw(sampledFrom(mentions), "writer's reference");
  const peer = tc.draw(sampledFrom(peers), "writer metadata");
  const missing = tc.draw(booleans(), "missing error");
  const inError = tc.draw(booleans(), "path in error");
  const n = tc.draw(integers({ minValue: 0, maxValue: 999 }), "path suffix");
  const directory = mention === "shallow directory" ? "/tmp" : `/tmp/project-${n}`;
  const path = `${directory}/item-${n}`;
  const reference = {
    file: path,
    directory,
    "shallow directory": directory,
    sibling: `${directory}-old/item-${n}`,
    "longer name": `${path}-old`,
    self: path,
  }[mention];
  const failing = { id: "target", name: "target", args: { files: [{ path }] } };
  const peerName = sources[peer]?.name ?? "unknown";
  const candidate = {
    id: "peer",
    name: peerName,
    args: { inputs: [[{ target: `copy '${reference}'` }]] },
  };
  const batch = mention === "self" ? [failing] : [failing, candidate];
  const error = `${missing ? "ENOENT" : "EACCES"}${inError ? ` '${path}'` : ""}`;
  return { mention, peer, missing, inError, failing, peerName, batch, error };
}

function checkBatch(tc: TestCase, hit: Hit<(typeof batchCases)[number]>) {
  const { mention, peer, missing, inError, failing, peerName, batch, error } = drawBatch(tc);
  const match = mention === "file" || mention === "directory";
  const canWrite = peer === "extension writer" || peer === "unknown writer";
  const possible = match && canWrite;
  expect(
    isParallelBatch(failing, error, batch, (name) =>
      isReadOnlyTool(name === peerName ? sources[peer] : undefined),
    ),
  ).toBe(missing && possible);
  hit(mention);
  hit(peer);
  markQualifiedCase(missing, possible, inError, hit);
}

function markQualifiedCase(
  missing: boolean,
  possible: boolean,
  inError: boolean,
  hit: Hit<(typeof batchCases)[number]>,
) {
  if (possible && !missing) {
    hit("ordinary failure");
  }
  if (possible && missing && !inError) {
    hit("args-only");
  }
}

describe("batch properties", () => {
  test("pairs missing paths with different potential writers through nested arguments", async () =>
    reachRun(propertySettings(), batchCases, checkBatch));
});
