import assert from "node:assert/strict";
import { mkdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  decodeConfiguration,
  dropRetiredPermissions,
  isLabel,
  loadConfiguration,
  permits,
  plainText,
  visibleText,
} from "../adapter/config.js";
import { stateLocations } from "../adapter/locations.js";
import { setupForm } from "../onboarding/menu/setup-form.js";
import { decodeGateway } from "../onboarding/schema.js";
import { drive } from "./onboarding/records-support.ts";
import { sandbox } from "./support/sandbox.js";

const base = {
  machineId: "alpha",
  socketPath: "/tmp/gateway.sock",
  scopeIds: ["team"],
  label: "label",
  policies: [],
};
const policy = { machineId: "alpha", scopeId: "team" };
const controls = [
  ...Array.from({ length: 32 }, (_, index) => index),
  ...Array.from({ length: 33 }, (_, index) => 127 + index),
];
const directional = [8234, 8235, 8236, 8237, 8238, 8294, 8295, 8296, 8297];
const bidi = [...directional, 1564, 8206, 8207];
const sequences = ["\u001b]0;title\u0007", "\u001b]52;c;eA==\u001b\\", "\u001b[31;1m", "\u009b31m"];

const notTabOrNewline = (code: number) => code !== 9 && code !== 10;

describe("Routing config", () => {
  test("loading returns exactly the saved settings and reports invalid contents without exposing them", async () => {
    const { agentDir } = await sandbox();
    await mkdir(agentDir);
    const path = join(agentDir, "pi-peers.json");
    await writeFile(path, JSON.stringify(base));
    await expect(loadConfiguration(agentDir)).resolves.toStrictEqual(base);
    for (const raw of ["{broken", JSON.stringify({ ...base, label: "private\u202evalue" })]) {
      await writeFile(path, raw);
      await expect(loadConfiguration(agentDir)).rejects.toStrictEqual(
        new Error("pi-peers.json is not valid"),
      );
    }
  });

  test("loading refuses a directory at the active configuration path", async () => {
    const { agentDir } = await sandbox();
    await mkdir(join(agentDir, "pi-peers.json"), { recursive: true });
    await expect(loadConfiguration(agentDir)).rejects.toThrow(
      /^Peers configuration could not be loaded$/u,
    );
  });

  test("retired permissions are no excuse to discard malformed policy entries", () => {
    const policies = [null, { ...policy, permissions: "read" }];
    const saved = { ...base, policies };
    expect(dropRetiredPermissions(saved)).toStrictEqual(saved);
    expect(() => decodeConfiguration(saved)).toThrow(/policies/u);
  });

  test("loading rejects invalid UTF-8 and a BOM rather than repairing a configuration", async () => {
    const { agentDir } = await sandbox();
    await mkdir(agentDir);
    const path = join(agentDir, "pi-peers.json");
    const withBadLabel = Buffer.from(JSON.stringify({ ...base, label: "a" }).replace('"a"', '"�"'));
    const broken = Buffer.concat([
      withBadLabel.subarray(0, withBadLabel.indexOf(Buffer.from("�"))),
      Buffer.from([0xff]),
      withBadLabel.subarray(withBadLabel.indexOf(Buffer.from("�")) + 3),
    ]);
    for (const raw of [broken, Buffer.from(`\ufeff${JSON.stringify(base)}`)]) {
      await writeFile(path, raw);
      await expect(loadConfiguration(agentDir)).rejects.toThrow(/^pi-peers.json is not valid$/u);
    }
  });

  test("reports an oversized configuration as a read failure with the size reason", async () => {
    const { agentDir } = await sandbox();
    await mkdir(agentDir);
    const path = join(agentDir, "pi-peers.json");
    const boundary = JSON.stringify(base).padEnd(32_768);
    await writeFile(path, boundary);
    await expect(loadConfiguration(agentDir)).resolves.toStrictEqual(base);
    await writeFile(path, `${boundary} `);
    await expect(loadConfiguration(agentDir)).rejects.toMatchObject({
      message: "Peers configuration could not be loaded",
      cause: { message: expect.stringMatching(/too large/u) as unknown },
    });
  });

  test("a policy naming a different machine cannot grant local push", () => {
    const config = decodeConfiguration({
      ...base,
      policies: [{ ...policy, machineId: "beta", permissions: ["push"] }],
    });
    expect(permits(config, "alpha", "team", "push")).toBe(false);
  });

  test("configuration accepts exact scope and policy count limits and refuses one more", () => {
    const policies = Array.from({ length: 256 }, () => ({
      machineId: "beta",
      scopeId: "team",
      permissions: [],
    }));
    const scopeIds = ["a", "b", "c", "d"];
    expect(decodeConfiguration({ ...base, scopeIds, policies })).toStrictEqual({
      ...base,
      scopeIds,
      policies,
    });
    expect(() => decodeConfiguration({ ...base, scopeIds: [...scopeIds, "e"] })).toThrow(
      /scopeIds|policies/u,
    );
    expect(() =>
      decodeConfiguration({
        ...base,
        policies: [...policies, { machineId: "beta", scopeId: "team", permissions: [] }],
      }),
    ).toThrow(/scopeIds|policies/u);
  });

  test("the label editor and adapter agree on byte limits and reject controls, bidi marks and malformed text", async () => {
    const draft = {
      choices: { ...policy, label: "label", permissions: ["push"] as const },
      socket: "/run/peers.sock",
      socketRequired: true,
      shared: false,
    };
    const form = setupForm({
      draft,
      details: () => "",
      apply: async () => assert.fail("Unexpected approval"),
      probe: async () => false,
    });
    const atLimit = "é".repeat(64);
    await drive(form, ["Label: label", atLimit]);
    expect(draft.choices.label).toBe(atLimit);
    expect(decodeConfiguration({ ...base, label: atLimit }).label).toBe(atLimit);
    const blank = await drive(form, [`Label: ${atLimit}`, ""]);
    expect(blank.inputs).toHaveLength(1);
    expect(draft.choices.label).toBe(atLimit);
    expect(() => decodeConfiguration({ ...base, label: "" })).toThrow(/label/u);
    const invalid = [
      "  ",
      "\ud800",
      `${atLimit}x`,
      ...[...controls, ...bidi].map((code) => `a${String.fromCodePoint(code)}b`),
    ];
    for (const label of invalid) {
      expect(isLabel(label)).toBe(false);
      expect(() => decodeConfiguration({ ...base, label })).toThrow(/label/u);
    }
    const rejected = await drive(form, [`Label: ${atLimit}`, ...invalid]);
    expect(rejected.inputs.slice(1).map((title) => title.split("\n").at(-1))).toStrictEqual(
      invalid.map(() => "Use 1–128 bytes of visible text."),
    );
    expect(draft.choices.label).toBe(atLimit);
  });

  test("loading preserves live permissions from an upgraded file without rewriting it", async () => {
    const { agentDir } = await sandbox();
    await mkdir(agentDir);
    const path = join(agentDir, "pi-peers.json");
    const raw = JSON.stringify({
      ...base,
      policies: [
        { ...policy, permissions: ["discover", "read", "push", "interest"] },
        { ...policy, permissions: [] },
      ],
    });
    await writeFile(path, raw);
    const loaded = await loadConfiguration(agentDir);
    expect(loaded).toStrictEqual({
      ...base,
      policies: [
        { ...policy, permissions: ["discover", "push"] },
        { ...policy, permissions: [] },
      ],
    });
    assert(loaded);
    expect(permits(loaded, "alpha", "team", "push")).toBe(true);
    await expect(readFile(path, "utf8")).resolves.toBe(raw);
  });

  test("retiring permissions preserves live order, duplicates, directions and already empty policies", () => {
    const config = { machineId: "alpha", socketPath: "/tmp/gateway.sock", scopeIds: ["team"] };
    const gateway = {
      ...config,
      policies: [
        { ...policy, direction: "incoming", permissions: ["read"] },
        { ...policy, direction: "incoming", permissions: ["push", "interest", "discover", "read"] },
        { ...policy, direction: "outgoing", permissions: [] },
        { ...policy, machineId: "beta", direction: "outgoing", permissions: ["discover"] },
        { ...policy, direction: "incoming", permissions: ["push", "discover"] },
      ],
    };
    const expected = {
      ...config,
      policies: [
        { ...policy, direction: "incoming", permissions: ["push", "discover"] },
        { ...policy, direction: "outgoing", permissions: [] },
        { ...policy, machineId: "beta", direction: "outgoing", permissions: ["discover"] },
        { ...policy, direction: "incoming", permissions: ["push", "discover"] },
      ],
    };
    const decoded = decodeGateway(gateway);
    expect(decoded).toStrictEqual(expected);
    expect(JSON.stringify(decodeGateway(decoded))).toBe(JSON.stringify(decoded));
    expect(JSON.stringify(dropRetiredPermissions(expected))).toBe(JSON.stringify(expected));
    expect(decodeGateway({ ...config, policies: [] })).toStrictEqual({ ...config, policies: [] });
    const adapter = decodeConfiguration({
      ...base,
      policies: gateway.policies.map(({ direction: _direction, ...row }) => row),
    });
    expect(adapter.policies).toStrictEqual([
      { ...policy, permissions: ["push", "discover"] },
      { ...policy, permissions: [] },
      { ...policy, machineId: "beta", permissions: ["discover"] },
      { ...policy, permissions: ["push", "discover"] },
    ]);
    expect(JSON.stringify(decodeConfiguration(adapter))).toBe(JSON.stringify(adapter));
  });

  test("local push needs the matching grant while joined remote scopes defer to the destination", () => {
    const config = decodeConfiguration({
      ...base,
      policies: [
        { ...policy, permissions: ["push"] },
        { ...policy, machineId: "beta", permissions: [] },
      ],
    });
    expect([
      permits(config, "alpha", "team", "push"),
      permits(config, "alpha", "team", "discover"),
      permits(config, "alpha", "other", "push"),
      permits(config, "beta", "team", "push"),
      permits(config, "gamma", "team", "discover"),
      permits(config, "beta", "other", "push"),
    ]).toStrictEqual([true, false, false, true, true, false]);
    for (const suffix of [...controls.map((code) => String.fromCodePoint(code)), ...sequences]) {
      expect(permits(config, `alpha${suffix}`, "team", "discover")).toBe(true);
      expect(permits(config, "alpha", `team${suffix}`, "push")).toBe(false);
      expect(permits(config, "beta", `team${suffix}`, "push")).toBe(false);
      for (const input of [
        { ...base, label: `label${suffix}` },
        { ...base, socketPath: `/tmp/peer${suffix}` },
        { ...base, scopeIds: [`team${suffix}`] },
        { ...base, policies: [{ ...policy, machineId: `alpha${suffix}`, permissions: ["push"] }] },
        { ...base, policies: [{ ...policy, scopeId: `team${suffix}`, permissions: ["push"] }] },
      ]) {
        expect(() => decodeConfiguration(input)).toThrow(/label|socketPath|scopeIds|policies/u);
      }
    }
  });

  test("display escapes each dangerous code point without losing neighbors, tabs or newlines", () => {
    const escapes = new Map(
      [...controls.filter((code) => notTabOrNewline(code)), ...directional].map((code) => [
        code,
        `\\u${code.toString(16).padStart(4, "0")}`,
      ]),
    );
    for (const [code, escape] of escapes) {
      expect(visibleText(`界a${String.fromCodePoint(code)}b😀`)).toBe(`界a${escape}b😀`);
    }
    expect(visibleText(`é\t\n${sequences.join("|")}`)).toBe(
      "é\t\n\\u001b]0;title\\u0007|\\u001b]52;c;eA==\\u001b\\|\\u001b[31;1m|\\u009b31m",
    );
    expect(visibleText("\u0020\u007e\u00a0\u2029\u202f\u2065\u206a")).toBe(
      "\u0020\u007e\u00a0\u2029\u202f\u2065\u206a",
    );
    for (const code of [...controls, ...directional, 0xa0, 8232, 8233, 12_288]) {
      expect(plainText(`a${String.fromCodePoint(code)}b`)).toBe("a b");
    }
  });

  test.each(["pi-peers.json", "pi-peers"])(
    "a dangling current %s still excludes saved legacy state",
    async (artifact) => {
      const { agentDir } = await sandbox();
      await mkdir(agentDir);
      const old = join(agentDir, "session-communication.json");
      const raw = JSON.stringify(base);
      await writeFile(old, raw);
      expect(stateLocations(agentDir).active.kind).toBe("legacy");
      const current = join(agentDir, artifact);
      await symlink("missing-target", current);
      const { active, ignored } = stateLocations(agentDir);
      expect([
        active.kind,
        active.config,
        active.socketRoot,
        ignored?.kind,
        ignored?.config,
        ignored?.socketRoot,
      ]).toStrictEqual([
        "current",
        join(agentDir, "pi-peers.json"),
        "pi-peers",
        "legacy",
        old,
        "comms",
      ]);
      await expect(loadConfiguration(agentDir)).resolves.toBeUndefined();
      await expect(readlink(current)).resolves.toBe("missing-target");
      await expect(readFile(old, "utf8")).resolves.toBe(raw);
    },
  );

  test.each(["session-communication.json", "comms"])(
    "a dangling legacy %s still selects the legacy set when current state is absent",
    async (artifact) => {
      const { agentDir } = await sandbox();
      await mkdir(agentDir);
      const dangling = join(agentDir, artifact);
      await symlink("missing-target", dangling);
      expect(stateLocations(agentDir)).toMatchObject({
        active: {
          kind: "legacy",
          config: join(agentDir, "session-communication.json"),
          socketRoot: "comms",
        },
        ignored: undefined,
      });
      await expect(loadConfiguration(agentDir)).resolves.toBeUndefined();
      await expect(readlink(dangling)).resolves.toBe("missing-target");
    },
  );

  test("a non-directory profile has no artifacts but an uninspectable profile fails closed", async () => {
    const { agentDir, root } = await sandbox();
    await writeFile(agentDir, "not a directory");
    expect(stateLocations(agentDir)).toMatchObject({
      active: { kind: "current" },
      ignored: undefined,
    });
    const loop = join(root, "loop");
    await symlink("loop", loop);
    expect(stateLocations(loop)).toMatchObject({
      active: { kind: "current", config: join(loop, "pi-peers.json") },
      ignored: { kind: "legacy", config: join(loop, "session-communication.json") },
    });
    await expect(loadConfiguration(loop)).rejects.toThrow(
      /^Peers configuration could not be loaded$/u,
    );
  });
});
