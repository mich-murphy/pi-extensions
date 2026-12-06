import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, optional, sampledFrom } from "@hegeldev/hegel/generators";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings";
import { decodeConfiguration, loadConfiguration } from "../adapter/config.js";
import type { Configuration } from "../adapter/config.js";
import { doctorReport, invalidFields } from "../onboarding/doctor.js";

type Field = {
  required: boolean;
  valid: ReadonlyArray<Schema.Json>;
  invalid: ReadonlyArray<Schema.Json>;
};

const fields = {
  machineId: { required: true, valid: ["host", "a-1"], invalid: ["Host", "", 3] },
  socketPath: {
    required: true,
    valid: ["/tmp/pi.sock"],
    invalid: ["relative", `/${"x".repeat(120)}`, "/tmp/\u0007"],
  },
  scopeIds: {
    required: true,
    valid: [["local"], ["a", "b"]],
    invalid: [[], ["a", "a"], ["bad scope"], "local"],
  },
  label: {
    required: true,
    valid: ["Pi", "界 session"],
    invalid: ["", "\u0007", "‮", " ", "x".repeat(129)],
  },
  policies: {
    required: true,
    valid: [
      [],
      [{ machineId: "beta", scopeId: "team", permissions: ["discover", "push"] }],
      [
        {
          machineId: "beta",
          scopeId: "team",
          permissions: ["discover", "read", "push", "interest"],
        },
      ],
    ],
    invalid: [
      [{ machineId: "beta", scopeId: "team", permissions: ["admin"] }],
      [{ machineId: "Beta", scopeId: "team", permissions: [] }],
      {},
    ],
  },
  shareBranch: { required: false, valid: [true, false], invalid: ["yes", 1] },
  maxWaitSeconds: { required: false, valid: [1, 60, 300], invalid: [0, 301, 1.5, "60"] },
} satisfies Record<keyof Configuration, Field>;

function accepted(value: Schema.Json): boolean {
  try {
    decodeConfiguration(value);

    return true;
  } catch {
    return false;
  }
}

function assertDoctorMatchesAdapter(tc: TestCase): void {
  const value: Record<string, Schema.Json> = {};
  const expected: Array<string> = [];

  for (const [name, field] of Object.entries<Field>(fields)) {
    const choice = tc.draw(sampledFrom(["absent", "valid", "invalid"] as const), name);

    if (choice === "absent") {
      expected.push(...(field.required ? [name] : []));
      continue;
    }

    value[name] = tc.draw(
      sampledFrom(choice === "valid" ? field.valid : field.invalid),
      `${name} value`,
    );
    expected.push(...(choice === "invalid" ? [name] : []));
  }

  const stray = tc.draw(optional(sampledFrom(["watch", "publications", "extra"])), "stray");

  if (stray !== null) {
    value[stray] = true;
    expected.push("unknown");
  }

  const reported = invalidFields(value);
  assert.equal(
    reported.length === 0,
    accepted(value),
    "the doctor and the adapter disagree on whether the config is valid",
  );
  assert.deepEqual(
    reported
      .map((entry) => entry.split(" ")[0] ?? entry)
      .toSorted((left, right) => left.localeCompare(right)),
    expected.toSorted((left, right) => left.localeCompare(right)),
    "the doctor named the wrong fields",
  );
}

describe("Hegel doctor configuration properties", () => {
  test(
    "the doctor reports problems exactly when the adapter rejects the config, naming each bad field",
    { timeout: propertyTimeout(30_000) },
    () => {
      assertHegel(propertySettings(200), (tc) => {
        assertDoctorMatchesAdapter(tc);
      });
    },
  );
});

const base = {
  machineId: "host",
  socketPath: "/unused-doctor.sock",
  scopeIds: ["team"],
  label: "Pi",
  policies: [],
};

function ofBytes(length: number, rune: string) {
  const width = Buffer.byteLength(rune);
  return rune.repeat(Math.floor(length / width)) + "x".repeat(length % width);
}

const policy = {
  machineId: "host",
  scopeId: "team",
  permissions: ["read", "discover", "interest"],
};
const privateKey = "äøß--unknown--";

function drawBoundaries(tc: TestCase) {
  const pathBytes = tc.draw(sampledFrom([99, 100, 101]));
  const labelBytes = tc.draw(sampledFrom([1, 127, 128, 129]));
  const scopes = tc.draw(sampledFrom([0, 1, 4, 5]));
  const policyCount = tc.draw(sampledFrom([0, 255, 256, 257]));
  const excess = tc.draw(sampledFrom(["none", "root", "nested", "both"]));
  const duplicate = scopes >= 2 && tc.draw(booleans());
  const rune = tc.draw(sampledFrom(["é", "界", "🙂"]));
  tc.note(JSON.stringify({ pathBytes, labelBytes, scopes, policyCount, excess, duplicate, rune }));
  return { pathBytes, labelBytes, scopes, policyCount, excess, duplicate, rune };
}

type BoundaryInput = ReturnType<typeof drawBoundaries>;

function boundaryConfig(input: BoundaryInput) {
  const { pathBytes, labelBytes, scopes, policyCount, excess, duplicate, rune } = input;
  const root = excess === "root" || excess === "both";
  const nested = excess === "nested" || excess === "both";
  const policies = Array.from({ length: policyCount }, (_, n) =>
    n === 0 && nested ? { ...policy, [privateKey]: "authored" } : policy,
  );
  const value = {
    ...base,
    socketPath: `/${ofBytes(pathBytes - 1, rune)}`,
    label: ofBytes(labelBytes, rune),
    scopeIds: Array.from({ length: scopes }, (_, n) => `s${duplicate ? 0 : n}`),
    policies,
  };
  const checks = {
    socketPath: pathBytes > 100,
    scopeIds: scopes < 1 || scopes > 4 || duplicate,
    label: labelBytes > 128,
    policies: policyCount > 256 || (nested && policyCount > 0),
    "unknown keys (remove unsupported fields)": root,
  };
  return {
    value: root ? { ...value, [privateKey]: "authored" } : value,
    expected: Object.entries(checks).flatMap(([field, invalid]) => (invalid ? [field] : [])),
  };
}

const boundaryReach = [
  "valid",
  "100 byte path",
  "101 byte path",
  "128 byte label",
  "129 byte label",
  "four scopes",
  "five scopes",
  "256 policies",
  "257 policies",
  "compound excess",
] as const;

function assertBoundaries(tc: TestCase, hit: (label: (typeof boundaryReach)[number]) => void) {
  const input = drawBoundaries(tc);
  const { value, expected } = boundaryConfig(input);
  assert.deepStrictEqual(invalidFields(value).toSorted(), expected.toSorted());
  assert.equal(accepted(value), expected.length === 0);
  const reached = {
    valid: expected.length === 0,
    "100 byte path": input.pathBytes === 100,
    "101 byte path": input.pathBytes === 101,
    "128 byte label": input.labelBytes === 128,
    "129 byte label": input.labelBytes === 129,
    "four scopes": input.scopes === 4 && !input.duplicate,
    "five scopes": input.scopes === 5 && !input.duplicate,
    "256 policies": input.policyCount === 256,
    "257 policies": input.policyCount === 257,
    "compound excess": input.excess === "both" && input.policyCount > 0,
  };
  for (const label of boundaryReach) {
    if (reached[label]) {
      hit(label);
    }
  }
}

async function inspectBytes(dir: string, bytes: Buffer) {
  await writeFile(join(dir, "pi-peers.json"), bytes);
  const report = await doctorReport(dir);
  return {
    loaded: await loadConfiguration(dir).then(
      () => true,
      () => false,
    ),
    reported: report.rows.find((row) => row.label === "Config file")?.level,
  };
}

describe("Doctor field budgets and config files", () => {
  test(
    "independent byte and count boundaries identify every invalid field in a compound config",
    { timeout: propertyTimeout(5000) },
    async () => {
      const reached = await reachRun(propertySettings(), boundaryReach, assertBoundaries);
      expect(reached.size).toBe(boundaryReach.length);
    },
  );

  test.fails("a label with visible text and a bidi control is invalid in both startup and Doctor", () => {
    const authored = { ...base, label: "x\u202e" };
    expect({ accepted: accepted(authored), fields: invalidFields(authored) }).toStrictEqual({
      accepted: false,
      fields: ["label"],
    });
  });

  test("Doctor and startup agree at the config file size boundary even with malformed UTF-8", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pa-doctor-"));
    try {
      const raw = Buffer.from(JSON.stringify({ ...base, label: "@" }));
      raw[raw.indexOf("@")] = 0xff;
      const atCap = Buffer.concat([raw, Buffer.alloc(32_768 - raw.length, " ")]);
      const inside = await inspectBytes(dir, atCap);
      expect(inside.loaded).toBe(inside.reported === "ok");
      await expect(
        inspectBytes(dir, Buffer.concat([atCap, Buffer.from(" ")])),
      ).resolves.toStrictEqual({ loaded: false, reported: "error" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
