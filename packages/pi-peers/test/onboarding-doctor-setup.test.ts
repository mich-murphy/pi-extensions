import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { doctorReport } from "../onboarding/doctor.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { prepareSetup } from "../onboarding/setup.js";
import { nativeFixture, noPins } from "./onboarding-fixtures.js";

describe("doctor reports the unfinished states that Setup routes on", () => {
  let fixture: Awaited<ReturnType<typeof nativeFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await nativeFixture();
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    const plan = localPlan(defaultChoices("Doctor"), setupPaths(agent).socket);
    await applyLocal(agent, plan, { acquire: async () => fixture.executable }, () => undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function both() {
    const supplied = { backend: { acquire: async () => fixture.executable }, description: "TEST" };
    const route = await prepareSetup(agent, vi.fn(), supplied, undefined, noPins);
    const report = await doctorReport(agent, { inMenu: true });
    const row = report.rows.find((item) => item.label === "Setup");

    return { route: route.value, level: row?.level, value: row?.value };
  }

  test("a working setup has no Setup row", async () => {
    await expect(both()).resolves.toStrictEqual({
      route: "Manage",
      level: undefined,
      value: undefined,
    });
  });
  test("an interrupted setup is marked and names the next step", async () => {
    await writeFile(setupPaths(agent).journal, JSON.stringify({ version: 1 }), { mode: 0o600 });
    await expect(both()).resolves.toStrictEqual({
      route: "Interrupted",
      level: "warn",
      value: "A previous setup did not finish. Choose Reset, then Setup again.",
    });
  });
  test("a leftover record that blocks Setup is marked with its reason", async () => {
    await writeFile(setupPaths(agent).prepared, "{}", { mode: 0o600 });
    await expect(both()).resolves.toStrictEqual({
      route: "Blocked",
      level: "warn",
      value:
        "Setup can't continue: a previous setup or reset did not finish. Choose Reset in /peers, then Setup again.",
    });
  });
  test("a missing gateway program is marked as needing repair", async () => {
    await rm(fixture.executable);
    await expect(both()).resolves.toStrictEqual({
      route: "Repair needed",
      level: "warn",
      value: "The installed gateway program needs repair. Choose Setup to repair it.",
    });
  });
});
