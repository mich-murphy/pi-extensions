import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertyTimeout } from "../../../test-support/hegel-settings.js";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { requestManagedRestart } from "../onboarding/managed.js";
import { MenuModel } from "../onboarding/menu/model.js";
import type { Outcome } from "../onboarding/menu/progress.js";
import { outcomeLines, storedOutcome } from "../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import { manageRoute } from "../onboarding/upgrade.js";
import { nativePropertySettings } from "./native-property-settings.js";
import { connected, extensionHost } from "./onboarding-extension-fixture.js";
import {
  builtGateway,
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
  const newHost = () =>
    extensionHost({
      backend: { acquire: async () => fixture.executable },
      description: "Native restart report fixture",
      tailscale: fixture.tailscale,
    });
  beforeEach(async () => {
    fixture = await tailscaleFixture("dev-02");
    agent = join(fixture.root, "agent");
    vi.stubEnv("HOME", fixture.root);
    vi.stubEnv("PI_CODING_AGENT_DIR", agent);
    host = newHost();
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
    await expect(host.command("setup", ["Keep and reconnect"])).resolves.toStrictEqual([]);
    expect(host.unusedAnswers()).toBe(1);
    host = newHost();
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

const grantModes = ["listen", "connect"] as const;
const reportReach = ["listen/true", "listen/false", "connect/true", "connect/false"];

function drawReport(tc: TestCase) {
  const mode = tc.draw(sampledFrom(grantModes));
  const named = tc.draw(booleans());
  const length = tc.draw(sampledFrom([1, 32, tc.draw(integers({ minValue: 1, maxValue: 32 }))]));
  const machineId = tc.draw(fromRegex(`[a-z][a-z0-9-]{${length - 1}}`));
  const scopeId = tc.draw(fromRegex("[A-Za-z0-9_-]{1,64}"));
  const port = tc.draw(
    sampledFrom([1, 7443, 65_535, tc.draw(integers({ minValue: 1, maxValue: 65_535 }))]),
  );
  return { mode, named, machineId, scopeId, port, length };
}

type ReportInput = ReturnType<typeof drawReport>;

async function reportTailscale(path: string, machine: string) {
  const status = {
    BackendState: "Running",
    MagicDNSSuffix: "test.ts.net",
    Self: {
      ID: "nSelf",
      DNSName: `${machine}.test.ts.net.`,
      TailscaleIPs: [TAILNET.self[0]],
    },
  };
  const whois = { Node: { Name: "other.test.ts.net.", Addresses: [`${TAILNET.otherAddress}/32`] } };
  await writeFile(
    path,
    `#!/bin/sh
if [ "$1" = status ]; then echo '${JSON.stringify(status)}'; else echo '${JSON.stringify(whois)}'; fi
`,
    { mode: 0o500 },
  );
}

async function persistLinkReport(input: ReportInput) {
  const agent = await mkdtempSocket("pg-");
  const tailscale = join(agent, "tailscale");
  try {
    const paths = setupPaths(agent);
    const plan = localPlan(
      { ...defaultChoices(input.machineId), machineId: input.machineId, scopeId: input.scopeId },
      paths.socket,
    );
    await applyLocal(agent, plan, { acquire: async () => builtGateway }, () => undefined);
    await reportTailscale(tailscale, input.machineId);
    const form = await manageRoute(
      agent,
      async () => undefined,
      undefined,
      {
        running: undefined,
        restart: async () => "acknowledged",
      },
      undefined,
      tailscale,
    );
    assert(form !== undefined);
    const reports: Array<Promise<Outcome>> = [];
    const model = new MenuModel(
      form((_title, _planned, work) => {
        reports.push(work(() => undefined));
      }),
    );
    model.activate("link");
    if (input.mode === "connect") {
      model.activate("connection");
    }
    if (input.named) {
      model.activate("host");
      await model.submit(TAILNET.otherAddress);
    }
    model.activate("port");
    await model.submit(String(input.port));
    assert(model.top.kind === "list");
    const gate = model.top.rows().find(({ id }) => id === "apply")?.value;
    model.activate("apply");
    return { reports: await Promise.all(reports), gate };
  } finally {
    await rm(agent, { recursive: true, force: true });
  }
}

function expectedGrant(input: ReportInput) {
  const base = {
    src: [input.named ? "other" : "<other computer>"],
    dst: [input.machineId],
    app: {
      "github.com/mich-murphy/cap/pi-peers": [
        { scopes: [input.scopeId], allow: ["discover", "push"] },
      ],
    },
  };
  return input.mode === "listen" ? { ...base, ip: [`tcp:${input.port}`] } : base;
}

function assertRestoredGrant(outcome: Outcome, expected: ReturnType<typeof expectedGrant>): void {
  const persisted = JSON.stringify(outcome);
  const restored = storedOutcome(JSON.parse(persisted));
  assert(restored !== undefined && restored.ok, persisted);
  const rendered = outcomeLines(restored).find((line) => line.includes('{"src"')) ?? "";
  assert(rendered !== "" && rendered === restored.grant);
  assert.deepStrictEqual(JSON.parse(rendered), expected);
}

async function linkGrantRoundTrip(tc: TestCase, hit: (label: string) => void) {
  const input = drawReport(tc);
  tc.note(JSON.stringify(input));
  const { reports, gate } = await persistLinkReport(input);
  if (input.mode === "connect" && !input.named) {
    assert(reports.length === 0 && gate === "Missing: Other computer");
  } else {
    assert(reports.length === 1 && reports[0] !== undefined);
    assertRestoredGrant(reports[0], expectedGrant(input));
  }
  hit(`${input.mode}/${input.named}`);
  hit(`length ${input.length}`);
  hit(`port ${input.port}`);
}

const reportSettings = nativePropertySettings(10);
const requiredReportReach =
  (reportSettings.testCases ?? 0) >= 100
    ? [...reportReach, "length 1", "length 32", "port 1", "port 65535"]
    : reportReach;

describe("restored Link grants", () => {
  test(
    "the copyable grant round-trips through the persisted Link report",
    async () => {
      await reachRun(reportSettings, requiredReportReach, linkGrantRoundTrip);
    },
    propertyTimeout(60_000, 100),
  );
});
