import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DefaultPackageManager, loadSkills } from "@earendil-works/pi-coding-agent";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test, vi } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { registerPiSkills } from "../index";
import type { ToggleHandlers } from "../index";
import { discoverProjectSkillPaths } from "../project-skill-paths";
import {
  fixtureGit,
  withDiscoveryDirectory,
  writeDiscoveryFile,
} from "./discovery-property-fixture";
import { fileChoices } from "./policy-property-fixture";

function writeSkill(directory: string, name: string, description = "A valid fixture") {
  return writeDiscoveryFile(
    join(directory, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n`,
  );
}

describe("supplemental skill discovery properties", () => {
  test.fails("skips the warned first supplemental copy without shadowing a valid mirror", async () => {
    await withDiscoveryDirectory(async (cwd, agentDir) => {
      fixtureGit(cwd, cwd, ["init", "-q"]);
      writeSkill(join(cwd, ".claude/skills"), "mirror", "x".repeat(1025));
      const valid = writeSkill(join(cwd, ".codex/skills"), "mirror");
      await expect(discoverProjectSkillPaths(cwd, agentDir)).resolves.toStrictEqual([valid]);
    });
  });

  test(
    "ranks valid mirrors by proximity without overriding reserved native names",
    async () => {
      await withDiscoveryDirectory(async (root, agentDir) => {
        const fixture = precedenceFixture(root);
        const hits = await reachRun(propertySettings(cases), precedenceLabels, async (tc, hit) => {
          const draw = drawPrecedence(tc);
          assumeKnownShadow(tc, draw);
          await assertPrecedence(fixture, agentDir, draw);
          markPrecedence(draw, hit);
        });
        expect(hits.get("valid-mirrors-at-two-depths")).toBeGreaterThan(0);
      });
    },
    propertyTimeout(5000, cases),
  );

  test(
    "trust changes only contribute cwd through the nearest Git boundary and skip missing packages",
    async () => {
      await withDiscoveryDirectory(async (root) => {
        const hits = await checkScope(root);
        expect(hits.get("missing-local-package")).toBeGreaterThan(0);
      });
    },
    propertyTimeout(5000, cases),
  );
});

const cases = 70;
const precedenceLabels = [
  "valid-mirrors-at-two-depths",
  "excluded-native-name",
  "explicit-reservation",
] as const;
const scopeLabels = [
  "nearest-git",
  "outside-git-cwd-only",
  "trust-in-both-directions",
  "missing-local-package",
] as const;

function precedenceFixture(root: string) {
  fixtureGit(root, root, ["init", "-q"]);
  const cwd = join(root, "project");
  const first = join(cwd, ".claude/skills");
  const second = join(root, ".codex/skills");
  const unique = writeSkill(second, "unrelated");
  const native = writeSkill(join(root, "explicit"), "mirror");
  return { cwd, first, second, unique, native };
}

function drawPrecedence(tc: TestCase) {
  return {
    first: tc.draw(booleans(), "valid closer copy"),
    second: tc.draw(booleans(), "valid root copy"),
    reservation: tc.draw(
      sampledFrom(["none", "native", "excluded", "explicit"] as const),
      "native reservation",
    ),
  };
}

async function assertPrecedence(
  fixture: ReturnType<typeof precedenceFixture>,
  agentDir: string,
  draw: ReturnType<typeof drawPrecedence>,
) {
  const { cwd, first, second, unique, native } = fixture;
  const description = "Valid description";
  const warned = "x".repeat(1025);
  const near = writeSkill(first, "mirror", draw.first ? description : warned);
  const far = writeSkill(second, "mirror", draw.second ? description : warned);
  const settingsEntries = {
    none: [],
    native: [native],
    excluded: [native, `-${native}`],
    explicit: [],
  };
  writeDiscoveryFile(
    join(cwd, ".pi/settings.json"),
    JSON.stringify({ skills: settingsEntries[draw.reservation] }),
  );
  const reservation = new Set(draw.reservation === "explicit" ? ["mirror"] : []);
  const actual = await discoverProjectSkillPaths(cwd, agentDir, reservation);
  const expected = [unique];
  if (draw.reservation === "none") {
    const winner = [
      [near, draw.first],
      [far, draw.second],
    ].find(([, valid]) => valid === true)?.[0];
    if (typeof winner === "string") {
      expected.push(winner);
    }
  }
  assert.deepEqual([...actual].toSorted(), expected.toSorted(), "supplemental winners");
  const activeNative =
    draw.reservation === "native" || draw.reservation === "explicit" ? [native] : [];
  const reloaded = loadSkills({
    cwd,
    agentDir,
    skillPaths: [...activeNative, ...actual],
    includeDefaults: false,
  });
  assert.deepEqual(reloaded.diagnostics, [], "final loader gets no collisions or warnings");
}

function scopeFixture(root: string) {
  const outer = join(root, "outer");
  const inner = join(outer, "inner");
  mkdirSync(inner, { recursive: true });
  fixtureGit(root, outer, ["init", "-q"]);
  fixtureGit(root, inner, ["init", "-q"]);
  const scratch = join(root, "outside");
  writeSkill(join(outer, ".claude/skills"), "above-git");
  writeSkill(join(root, ".claude/skills"), "above-scratch");
  return { nested: depthSamples(inner, true), outside: depthSamples(scratch, false) };
}

function depthSamples(base: string, inGit: boolean) {
  const dirs = [base, join(base, "one"), join(base, "one", "two")];
  const skills = dirs.map((dir, i) => writeSkill(join(dir, ".codex/skills"), `depth-${i}`));
  return dirs.map((cwd, i) => {
    const missing = join(cwd, "missing-local-package");
    writeDiscoveryFile(join(cwd, ".pi/settings.json"), JSON.stringify({ packages: [missing] }));
    return {
      cwd,
      missing,
      expected: inGit ? skills.slice(0, i + 1).toReversed() : skills.slice(i, i + 1),
    };
  });
}

function discoveryHook() {
  let discover: ToggleHandlers["resources_discover"] | undefined;
  registerPiSkills(
    {
      on: <K extends keyof ToggleHandlers>(name: K, handler: ToggleHandlers[K]) => {
        const bindings: Partial<ToggleHandlers> = { [name]: handler };
        discover ??= bindings.resources_discover;
      },
      registerCommand: () => undefined,
      getCommands: () => [],
      exec: async () => {
        throw new Error("discovery must not invoke pi.exec");
      },
    },
    {
      load: () => Result.succeed(fileChoices([])),
      set: () => {
        throw new Error("discovery must not write policy");
      },
    },
    () => undefined,
  );
  assert.ok(discover);
  return discover;
}

async function assertTrust(
  sample: ReturnType<typeof depthSamples>[number],
  order: boolean,
  resolve: ReturnType<typeof spyOnResolve>,
) {
  const { cwd, expected, missing } = sample;
  const discover = discoveryHook();
  resolve.mockClear();
  for (const trusted of [order, !order, order]) {
    const result = await discover(
      { type: "resources_discover", cwd, reason: "startup" },
      { cwd, isProjectTrusted: () => trusted },
    );
    assert.deepEqual(result, trusted ? { skillPaths: expected } : undefined);
  }
  assert.equal(
    resolve.mock.calls.length,
    order ? 2 : 1,
    "untrusted discovery does not resolve packages",
  );
  for (const [onMissing] of resolve.mock.calls) {
    assert.equal(await onMissing?.(missing), "skip", "missing package is not installed");
  }
}

const spyOnResolve = () => vi.spyOn(DefaultPackageManager.prototype, "resolve");

function assumeKnownShadow(tc: TestCase, draw: ReturnType<typeof drawPrecedence>) {
  tc.assume(draw.first || !draw.second || draw.reservation !== "none");
}

function markPrecedence(
  draw: ReturnType<typeof drawPrecedence>,
  hit: Hit<(typeof precedenceLabels)[number]>,
) {
  if (draw.first && draw.second && draw.reservation === "none") {
    hit("valid-mirrors-at-two-depths");
  }
  if (draw.reservation === "excluded") {
    hit("excluded-native-name");
  }
  if (draw.reservation === "explicit") {
    hit("explicit-reservation");
  }
}

async function checkScope(root: string) {
  const layout = scopeFixture(root);
  const resolve = spyOnResolve();
  try {
    return await reachRun(propertySettings(cases), scopeLabels, async (tc, hit) => {
      const where = tc.draw(sampledFrom(["nested", "outside"] as const));
      const depth = tc.draw(integers({ minValue: 0, maxValue: 2 }));
      const order = tc.draw(booleans(), "start trusted");
      const sample = layout[where][depth];
      assert.ok(sample);
      await assertTrust(sample, order, resolve);
      hit(where === "nested" ? "nearest-git" : "outside-git-cwd-only");
      hit("trust-in-both-directions");
      hit("missing-local-package");
    });
  } finally {
    resolve.mockRestore();
  }
}
