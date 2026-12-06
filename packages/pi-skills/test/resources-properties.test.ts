import assert from "node:assert/strict";
import { join } from "node:path";
import type { Skill, SourceInfo } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { resourcePathId } from "../resource-path";
import { ResourcePolicy, toggleResources } from "../resources";
import { withDiscoveryDirectory } from "./discovery-property-fixture";
import { fileChoices, fixtureResource, fixtureSkill } from "./policy-property-fixture";

const inventoryLabels = [
  "declared-and-foreign-temporary",
  "normalized-alias",
  "stale-manual-enable",
] as const;

function tags(root: string, agentDir: string) {
  return [
    {
      id: join(agentDir, "skills/managed/SKILL.md"),
      label: "shared",
      source: "local",
      scope: "user",
      origin: "top-level",
      admitted: "global",
    },
    {
      id: join(root, "native/SKILL.md"),
      label: "shared",
      source: "local",
      scope: "project",
      origin: "top-level",
      admitted: "project",
    },
    {
      id: join(root, "manual/SKILL.md"),
      label: "manual",
      source: "local",
      scope: "project",
      origin: "top-level",
      admitted: "project",
    },
    {
      id: join(root, "extra/SKILL.md"),
      label: "extra",
      source: "extension:pi-skills",
      scope: "temporary",
      origin: "top-level",
      admitted: "project",
    },
    {
      id: join(root, "foreign/SKILL.md"),
      label: "foreign",
      source: "extension:other",
      scope: "temporary",
      origin: "top-level",
      admitted: null,
    },
    {
      id: join(root, "cli/SKILL.md"),
      label: "cli",
      source: "cli",
      scope: "temporary",
      origin: "top-level",
      admitted: null,
    },
    {
      id: join(root, "package/SKILL.md"),
      label: "package",
      source: "local",
      scope: "project",
      origin: "package",
      admitted: null,
    },
  ] as const satisfies ReadonlyArray<
    Pick<SourceInfo, "scope" | "origin" | "source"> & {
      id: string;
      label: string;
      admitted: "global" | "project" | null;
    }
  >;
}

function drawInventory(tc: TestCase, root: string, agentDir: string) {
  const rows = tags(root, agentDir).map(({ id, label, ...tag }) => ({
    id,
    label,
    tag,
    manual: label === "manual" || tc.draw(booleans(), `${label} manual`),
    override: label === "manual" || tc.draw(booleans(), `${label} override`),
    rank: tc.draw(integers({ minValue: 0, maxValue: 12 })),
  }));
  const aliasRank = tc.draw(integers({ minValue: 0, maxValue: 12 }));
  return { rows, aliasRank };
}

type Row = ReturnType<typeof drawInventory>["rows"][number];

function toSkill({ id, label, tag, manual }: Row): Skill {
  return {
    ...fixtureSkill(fixtureResource(id, "skill", label)),
    sourceInfo: { path: id, source: tag.source, scope: tag.scope, origin: tag.origin },
    disableModelInvocation: manual,
  };
}

function assertInventory(root: string, { rows, aliasRank }: ReturnType<typeof drawInventory>) {
  const native = rows.find((row) => row.id === join(root, "native/SKILL.md"));
  assert.ok(native);
  const alias = { ...native, id: `${root}/native/ignored/../SKILL.md`, rank: aliasRank };
  const skills = [...rows, alias].toSorted((a, b) => a.rank - b.rank).map((row) => toSkill(row));
  const contributed = new Set([resourcePathId(join(root, "extra/SKILL.md"), root)]);
  const entries = rows.filter(({ override }) => override).map(({ id }) => [id, "enabled"] as const);
  const policies = [new ResourcePolicy(fileChoices([])), new ResourcePolicy(fileChoices(entries))];
  const actual = toggleResources({ cwd: root, skills }, contributed);
  const expected = rows
    .filter(({ tag }) => tag.admitted !== null)
    .toSorted((a, b) =>
      `${a.tag.admitted}:${a.label}`.localeCompare(`${b.tag.admitted}:${b.label}`),
    );
  assert.deepEqual(
    actual.map(({ id, origin, label }) => ({ id, origin, label })),
    expected.map(({ id, tag, label }) => ({ id, origin: tag.admitted, label })),
  );
  assert.deepEqual(
    actual.map((row) => policies.map((policy) => policy.value(row))),
    expected.map((row) => expectedChoices(row)),
  );
}

function expectedChoices({ tag, manual, override }: Row) {
  const initial = !manual && tag.admitted === "global";
  return [initial, initial || (!manual && override)].map((on) => (on ? "enabled" : "disabled"));
}

describe("toggle inventory properties", () => {
  test("filters mixed sources and normalizes duplicate paths before applying defaults and overrides", async () => {
    const hits = await withDiscoveryDirectory(async (root, agentDir) =>
      reachRun(propertySettings(100), inventoryLabels, (tc, hit) => {
        assertInventory(root, drawInventory(tc, root, agentDir));
        hit("declared-and-foreign-temporary");
        hit("normalized-alias");
        hit("stale-manual-enable");
      }),
    );
    expect(hits.size).toBe(inventoryLabels.length);
  });
});
