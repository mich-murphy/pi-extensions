import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { doctor, doctorReport, remoteStatus } from "../../onboarding/doctor.js";
import { managedSnapshot } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { gatewayStub, sandbox, seedManaged } from "./support.js";

function json(value: unknown) {
  return { stdout: JSON.stringify(value) };
}

describe("remote diagnose", () => {
  test("Doctor checks a local-only saved configuration without changing its files or starting a daemon", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    const { paths } = await seedManaged(box, stub.executable);
    const files = [paths.adapter, paths.gateway, paths.metadata, paths.installed];
    const before = await Promise.all(files.map(async (path) => readFile(path)));
    const entries = await readdir(paths.directory);
    const report = await doctor(box.agentDir);
    expect(report).toContain(
      "Remote config snapshot: disabled. Checked from the saved configuration, not the live link.",
    );
    expect(report).toContain("✓ Remote link: None (this machine only)");
    expect(stub.calls()).toStrictEqual([
      ["--version", "--json"],
      ["--diagnose", paths.gateway],
    ]);
    await expect(Promise.all(files.map(async (path) => readFile(path)))).resolves.toStrictEqual(
      before,
    );
    await expect(readdir(paths.directory)).resolves.toStrictEqual(entries);
  });

  test.each([
    ["retired certificates", { state: "retired-certificates" }, {}, "retired-certificates"],
    [
      "future state and reason",
      { state: "future-state", reason: "new-reason" },
      { reason: "new-reason" },
      "future-state (new-reason)",
    ],
    [
      "configured Tailscale trust",
      {
        state: "configured",
        trust: "tailscale",
        endpoint: { mode: "listen", address: "100.64.0.1:7443" },
        self: { name: "laptop" },
      },
      { self: "laptop", endpoint: { mode: "listen", address: "100.64.0.1:7443" } },
      "configured (trust tailscale)",
    ],
    [
      "one-letter status fields",
      { state: "s", reason: "r", trust: "t" },
      { reason: "r" },
      "s (r, trust t)",
    ],
    [
      "64-letter status fields",
      { state: "s".repeat(64), reason: "r".repeat(64), trust: "t".repeat(64) },
      { reason: "r".repeat(64) },
      `${"s".repeat(64)} (${"r".repeat(64)}, trust ${"t".repeat(64)})`,
    ],
  ] as const)(
    "diagnose accepts %s as a saved snapshot rather than a live result",
    async (_name, remote, fields, text) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, {
        diagnose: json({ version: 1, machineId: "laptop", remote }),
      });
      const { setup, paths } = await seedManaged(box, stub.executable);
      await expect(managedSnapshot(setup)).resolves.toStrictEqual({
        state: remote.state,
        machineId: "laptop",
        ...fields,
        text: `Remote config snapshot: ${text}. Checked from the saved configuration, not the live link.`,
      });
      expect(stub.calls()).toStrictEqual([["--diagnose", paths.gateway]]);
    },
  );

  test.each([
    ["version two", 2, { state: "disabled" }],
    ["uppercase state", 1, { state: "Unknown" }],
    ["spaces in reason", 1, { state: "degraded", reason: "bad reason" }],
    ["empty state", 1, { state: "" }],
    ["empty reason", 1, { state: "degraded", reason: "" }],
    ["empty trust", 1, { state: "configured", trust: "" }],
    ["65-letter state", 1, { state: "s".repeat(65) }],
    ["65-letter reason", 1, { state: "degraded", reason: "r".repeat(65) }],
    ["65-letter trust", 1, { state: "configured", trust: "t".repeat(65) }],
  ] as const)("diagnose refuses an unexpected report with %s", async (_name, version, remote) => {
    const box = await sandbox();
    const stub = await gatewayStub(box, { diagnose: json({ version, remote }) });
    const { paths, setup } = await seedManaged(box, stub.executable);
    await expect(managedSnapshot(setup)).rejects.toThrow(
      "The gateway program gave an unexpected status report",
    );
    expect(stub.calls()).toStrictEqual([["--diagnose", paths.gateway]]);
  });

  test.each([
    [
      "a listening endpoint",
      { endpoint: { mode: "listen", address: "100.64.0.1:7443" } },
      "Tailscale: this computer is laptop. Listening on 100.64.0.1:7443. Peer dev-01 (StableID n2, tags tag:dev) may discover, reply in local here. The live link is not checked here.",
    ],
    [
      "no endpoint",
      {},
      "Tailscale: this computer is laptop. Peer dev-01 (StableID n2, tags tag:dev) may discover, reply in local here. The live link is not checked here.",
    ],
  ] as const)(
    "Doctor and Status show an ok configured link with %s",
    async (_name, fields, value) => {
      const box = await sandbox();
      const remote = {
        state: "configured",
        trust: "tailscale",
        self: { name: "laptop" },
        peer: {
          name: "dev-01",
          stableId: "n2",
          tags: ["tag:dev"],
          allow: [{ scope: "local", actions: ["discover", "reply"] }],
        },
        ...fields,
      };
      const stub = await gatewayStub(box, {
        diagnose: json({ version: 1, machineId: "laptop", remote }),
      });
      const plan = localPlan(defaultChoices("laptop"), join(box.root, "s"));
      const endpoint = { mode: "listen", address: "100.64.0.1:7443" } as const;
      const { paths } = await seedManaged(box, stub.executable, {
        plan: { ...plan, gateway: { ...plan.gateway, remote: { endpoint } } },
      });

      const report = await doctorReport(box.agentDir, { inMenu: true });
      expect(report.rows.filter(({ label }) => label === "Remote link")).toStrictEqual([
        { label: "Remote link", level: "ok", value },
      ]);
      await expect(remoteStatus(box.agentDir)).resolves.toBe(`✓ Remote link: ${value}`);
      expect(stub.calls()).toStrictEqual([
        ["--version", "--json"],
        ["--diagnose", paths.gateway],
        ["--diagnose", paths.gateway],
      ]);
    },
  );

  test.each([
    ["degraded listener after a rename", "degraded", "listen", "mut1ny", { reason: "own-name" }],
    ["purportedly configured listener", "configured", "listen", "studio", null],
    ["purportedly configured connector", "configured", "connect", "studio", null],
  ] as const)(
    "Doctor and status expose a name mismatch in a %s even with a grant",
    async (_name, state, mode, name, reason) => {
      const box = await sandbox();
      const endpoint = { mode, address: "100.64.0.1:7443" };
      const remote = {
        state,
        endpoint,
        self: { name },
        peer: {
          name: "other",
          stableId: "nPeer",
          tags: [],
          allow: [{ scope: "local", actions: ["discover", "push"] }],
        },
        ...reason,
      };
      const stub = await gatewayStub(box, {
        diagnose: json({ version: 1, machineId: "laptop", remote }),
      });
      const plan = localPlan(defaultChoices("laptop"), join(box.root, "s"));
      const { paths } = await seedManaged(box, stub.executable, {
        plan: { ...plan, gateway: { ...plan.gateway, remote: { endpoint } } },
      });
      const expected = `✗ Remote link: this computer's tailnet name is ${name} but its machine name is laptop. Change Machine to ${name} in Setup, or rename this computer in Tailscale, then link again. This machine still works locally.`;
      const report = await doctor(box.agentDir);
      expect(report).toContain(expected);
      expect(report).not.toContain("may discover, push");
      await expect(remoteStatus(box.agentDir)).resolves.toBe(expected);
      expect(stub.calls()).toStrictEqual([
        ["--version", "--json"],
        ["--diagnose", paths.gateway],
        ["--diagnose", paths.gateway],
      ]);
    },
  );
});
