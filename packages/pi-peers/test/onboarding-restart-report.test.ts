import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setupPaths } from "../onboarding/backend.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import { outcomeLines, storedOutcome } from "../onboarding/menu/progress.js";
import { connected, extensionHost } from "./onboarding-extension-fixture.js";
import {
  nativeIncarnation,
  nativeUntil,
  TAILNET,
  tailscaleFixture,
} from "./onboarding-fixtures.js";

async function localSetup(host: ReturnType<typeof extensionHost>) {
  await host.command("setup", ["Machine=dev-02", "APPLY"]);
  return { peer: await connected(host) };
}

describe("native setup restart and report regressions", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  let host: ReturnType<typeof extensionHost>;
  beforeEach(async () => {
    fixture = await tailscaleFixture("dev-02");
    agent = join(fixture.root, "agent");
    vi.stubEnv("HOME", fixture.root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    host = extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Native restart report fixture",
      tailscale: fixture.tailscale,
    });
  });
  afterEach(async () => {
    await host.event("session_shutdown");
    await nativeUntil(async () => !existsSync(setupPaths(agent).socket));
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
  test("an unconfirmed link restart keeps the grant and other-computer instructions", async () => {
    host = extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Unconfirmed link restart fixture",
      tailscale: fixture.tailscale,
      restart: async (setup, locked) => {
        await requestManagedRestart(setup, locked);
        return "uncertain";
      },
    });
    await localSetup(host);
    const messages = await host.command("setup", [
      "Link a remote computer",
      `Other computer=${TAILNET.other}`,
      "APPLY",
    ]);
    const summary = messages.join(" ");
    expect(summary).toContain("Linked over Tailscale");
    expect(summary).toContain("No second request was sent.");
    expect(summary).toContain("grant");
    expect(summary).toContain("Then link the other computer the same way and choose Doctor");
    const restored = storedOutcome(host.reports.at(-1));
    assert(restored !== undefined);
    const report = outcomeLines(restored).join("\n");
    expect(report).toContain("No second request was sent.");
    expect(report).toContain(
      "Then link the other computer the same way and choose Doctor (see docs/remote-setup.md).",
    );
    expect(report).toContain(`"src":["${TAILNET.other}"]`);
  });

  test("Keep and reconnect loads saved settings when this Pi has no runtime", async () => {
    const { peer } = await localSetup(host);
    await host.event("session_shutdown");
    const kept = await host.command("setup", ["Keep and reconnect"]);
    expect(kept.join(" ")).toContain("Connected with the saved settings");
    const after = await connected(host);
    expect(after.runtimeNonce).not.toBe(peer.runtimeNonce);
  });

  test("retrying an already-live Link replaces the socket even though the hash matches", async () => {
    await localSetup(host);
    const link = ["Link a remote computer", `Other computer=${TAILNET.other}`, "APPLY"];
    await host.command("setup", link);
    const socket = setupPaths(agent).socket;
    const before = await nativeIncarnation(socket);
    const result = await host.command("setup", link);
    expect(result.join(" ")).toContain("Linked over Tailscale");
    await expect(nativeIncarnation(socket)).resolves.not.toBe(before);
  });
});
