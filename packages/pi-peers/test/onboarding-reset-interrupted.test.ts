import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, resetLocal, setupPaths } from "../onboarding/backend.js";
import { doctorReport } from "../onboarding/doctor.js";
import { digest } from "../onboarding/files.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { prepareSetup } from "../onboarding/setup.js";
import { nativeFixture, noPins } from "./onboarding-fixtures.js";

describe("a reset that stopped after archiving pi-peers.json", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function route() {
    const supplied = { backend: { acquire: async () => fixture.executable }, description: "TEST" };
    const shown = await prepareSetup(agent, vi.fn(), supplied, undefined, noPins);

    return shown.value;
  }

  test("the menu shows Interrupted, not Set up; Reset finishes it and Setup is offered again", async () => {
    const paths = setupPaths(agent);
    const plan = localPlan(defaultChoices("Reset"), paths.socket);
    const backend = { acquire: async () => fixture.executable };
    await applyLocal(agent, plan, backend, () => undefined);

    const entries = await Promise.all(
      [paths.adapter, paths.gateway, paths.metadata].map(async (path) => ({
        path,
        backup: `${path}.disabled-fixture`,
        sha256: digest(await readFile(path)),
      })),
    );

    await writeFile(join(paths.directory, "reset.json"), JSON.stringify(entries), { mode: 0o600 });
    await rename(paths.adapter, `${paths.adapter}.disabled-fixture`);
    await expect(applyLocal(agent, plan, backend, () => undefined)).rejects.toThrow(
      "peers is already set up or a setup did not finish",
    );
    const report = await doctorReport(agent, { inMenu: true });
    expect([await route(), report.rows.find((row) => row.label === "Setup")?.level]).toStrictEqual([
      "Interrupted",
      "warn",
    ]);
    await resetLocal(agent);
    await expect(route()).resolves.toBe("Set up");
    await applyLocal(agent, plan, backend, () => undefined);
    await expect(route()).resolves.toBe("Manage");
  });
  test("a repair ledger left alone is Interrupted, because Apply refuses on it", async () => {
    const paths = setupPaths(agent);
    const plan = localPlan(defaultChoices("Ledger"), paths.socket);
    await mkdir(paths.directory, { recursive: true, mode: 0o700 });
    await expect(route()).resolves.toBe("Set up");
    await writeFile(join(paths.directory, "repair.json"), "{}", { mode: 0o600 });
    await expect(
      applyLocal(agent, plan, { acquire: async () => fixture.executable }, () => undefined),
    ).rejects.toThrow("peers is already set up or a setup did not finish");
    const report = await doctorReport(agent, { inMenu: true });
    expect([await route(), report.rows.find((row) => row.label === "Setup")?.level]).toStrictEqual([
      "Interrupted",
      "warn",
    ]);
  });
});
