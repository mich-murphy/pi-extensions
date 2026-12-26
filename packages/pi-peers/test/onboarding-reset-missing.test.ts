import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, resetLocal, setupPaths } from "../onboarding/backend.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { RefusalError } from "../onboarding/refusal.js";
import { nativeFixture } from "./onboarding-fixtures.js";

describe("reset when the recorded gateway program is missing", () => {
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

  test("refuses with a reason and a fix the user can act on, not a raw ENOENT", async () => {
    const plan = localPlan(defaultChoices("Reset"), setupPaths(agent).socket);
    await applyLocal(agent, plan, { acquire: async () => fixture.executable }, () => undefined);
    await rm(fixture.executable);
    const refusal = await resetLocal(agent).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RefusalError);
    expect(refusal).toMatchObject({
      reason: "the gateway program that setup installed is missing",
      fix: "Choose Setup to repair the installation, then Reset again",
    });
  });
});
