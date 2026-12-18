import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { applyLocal, setupPaths } from "../onboarding/backend.js";
import { doctorReport, remoteStatus } from "../onboarding/doctor.js";
import { digest } from "../onboarding/files.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { LocalPlan } from "../onboarding/plan.js";
import { grantInto, linkedPlan, unlinkedPlan } from "../onboarding/remote.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";
import { findTailscale, resolveHost, tailscaleSelf, whoisName } from "../onboarding/tailscale.js";
import type { ActivatePlan } from "../onboarding/upgrade.js";
import { dialog, setupCommand, TAILNET, tailscaleFixture } from "./onboarding-fixtures.js";

const LINK = "Link a remote computer";

type DiagnosedRemote = {
  readonly state: string;
  readonly reason?: string;
  readonly trust?: string;
  readonly endpoint?: { readonly mode: string; readonly address: string };
  readonly self?: {
    readonly name: string;
    readonly stableId: string;
    readonly addresses: ReadonlyArray<string>;
  };
  readonly peer?: {
    readonly name: string;
    readonly stableId?: string;
    readonly tags: ReadonlyArray<string>;
    readonly allow: ReadonlyArray<{
      readonly scope: string;
      readonly actions: ReadonlyArray<string>;
    }>;
  };
};
const CAP = "github.com/mich-murphy/cap/pi-peers";

function basePlan(): LocalPlan {
  return localPlan(defaultChoices("laptop"), "/private/owned/s");
}

function titles(ctx: ReturnType<typeof dialog>): string {
  return vi
    .mocked(ctx.ui.select)
    .mock.calls.map(([title]) => title)
    .join("\n");
}

function notices(ctx: ReturnType<typeof dialog>): string {
  return vi
    .mocked(ctx.ui.notify)
    .mock.calls.map(([message]) => message)
    .join("\n");
}

async function grantSample(ctx: ReturnType<typeof dialog>, name: string): Promise<void> {
  await expect(`${notices(ctx)}\n`).toMatchFileSnapshot(
    `__snapshots__/onboarding-tailscale/grant-${name}.txt`,
  );
}

function remoteRow(report: Awaited<ReturnType<typeof doctorReport>>) {
  return report.rows.find((row) => row.label === "Remote link");
}

describe("Tailscale link plans", () => {
  test("a local plan writes own-machine policies without a direction", () => {
    expect(basePlan().gateway.policies).toStrictEqual([
      { machineId: "laptop", scopeId: "local", permissions: ["discover", "push"] },
    ]);
  });
  test("a new link omits the reply window for compatibility with older gateways", () => {
    const endpoint = { mode: "connect" as const, address: "100.64.0.2:7443" };
    expect(linkedPlan(basePlan(), endpoint).gateway.remote).toStrictEqual({ endpoint });
    const pinned = linkedPlan(basePlan(), endpoint, "/opt/tailscale");
    expect(pinned.gateway.remote).toStrictEqual({ endpoint, tailscale: "/opt/tailscale" });
    expect(decodeGateway(parseJson(JSON.stringify(pinned.gateway)))).toStrictEqual(pinned.gateway);
  });
  test("an explicit reply window survives decoding and relinking", () => {
    const endpoint = { mode: "connect" as const, address: "100.64.0.2:7443" };
    const linked = linkedPlan(basePlan(), endpoint);
    const saved = {
      ...linked.gateway,
      remote: { endpoint, replyWindowSeconds: 120 },
    };
    const gateway = decodeGateway(parseJson(JSON.stringify(saved)));
    expect(gateway).toStrictEqual(saved);
    const moved = { ...endpoint, address: "100.64.0.3:7443" };
    expect(linkedPlan({ ...linked, gateway }, moved).gateway.remote).toStrictEqual({
      endpoint: moved,
      replyWindowSeconds: 120,
    });
  });
  test.each([null, 59, 60.5, 86_401, "120"])(
    "rejects a reply window of %s",
    (replyWindowSeconds) => {
      const remote = {
        endpoint: { mode: "connect", address: "100.64.0.2:7443" },
        replyWindowSeconds,
      };
      const config = { ...basePlan().gateway, remote };
      expect(() => decodeGateway(parseJson(JSON.stringify(config)))).toThrow("replyWindowSeconds");
    },
  );
  test("an explicit refresh interval survives decoding and relinking", () => {
    const endpoint = { mode: "connect" as const, address: "100.64.0.2:7443" };
    const linked = linkedPlan(basePlan(), endpoint);
    const saved = {
      ...linked.gateway,
      remote: { endpoint, refreshMilliseconds: 300 },
    };
    const gateway = decodeGateway(parseJson(JSON.stringify(saved)));
    expect(gateway).toStrictEqual(saved);
    const moved = { ...endpoint, address: "100.64.0.3:7443" };
    expect(linkedPlan({ ...linked, gateway }, moved).gateway.remote).toStrictEqual({
      endpoint: moved,
      refreshMilliseconds: 300,
    });
  });
  test.each([null, 249, 250.5, 3_600_001, "300"])(
    "rejects a refresh interval of %s",
    (refreshMilliseconds) => {
      const remote = {
        endpoint: { mode: "connect", address: "100.64.0.2:7443" },
        refreshMilliseconds,
      };
      const config = { ...basePlan().gateway, remote };
      expect(() => decodeGateway(parseJson(JSON.stringify(config)))).toThrow("refreshMilliseconds");
    },
  );
  test("an old file with remote policies and directions decodes; linking drops them", () => {
    const old = {
      ...basePlan().gateway,
      policies: [
        { machineId: "laptop", scopeId: "local", permissions: ["push"], direction: "outgoing" },
        { machineId: "dev-01", scopeId: "local", permissions: ["push"], direction: "incoming" },
      ],
    };
    const decoded = decodeGateway(parseJson(JSON.stringify(old)));
    const plan = { ...basePlan(), gateway: decoded };
    const linked = linkedPlan(plan, { mode: "listen", address: "100.64.0.1:7443" });
    expect(linked.gateway.policies).toStrictEqual([
      { machineId: "laptop", scopeId: "local", permissions: ["push"] },
    ]);
    expect(unlinkedPlan(linked).gateway.remote).toBeUndefined();
  });
  test("a CA or key field next to the Tailscale endpoint is refused", () => {
    const linked = linkedPlan(basePlan(), { mode: "listen", address: "100.64.0.1:7443" });
    const mixed = {
      ...linked.gateway,
      remote: { endpoint: { mode: "listen", address: "100.64.0.1:7443" }, crls: ["/c.crl"] },
    };
    expect(() => decodeGateway(parseJson(JSON.stringify(mixed)))).toThrow("crls");
  });
  test("the grant names both computers, the scope and, for a listener, its port", () => {
    expect(grantInto("laptop", "dev-01", "work", 7443)).toStrictEqual({
      src: ["dev-01"],
      dst: ["laptop"],
      ip: ["tcp:7443"],
      app: { [CAP]: [{ scopes: ["work"], allow: ["discover", "push"] }] },
    });
    expect(grantInto("laptop", "dev-01", "work", undefined)).toStrictEqual({
      src: ["dev-01"],
      dst: ["laptop"],
      app: { [CAP]: [{ scopes: ["work"], allow: ["discover", "push"] }] },
    });
  });
});

describe("the tailscale command", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  beforeEach(async () => {
    fixture = await tailscaleFixture("laptop");
  });
  afterEach(async () => {
    await rm(fixture.root, { recursive: true, force: true });
  });

  test("the first present candidate is used; none present means not installed", async () => {
    const missing = join(fixture.root, "absent", "tailscale");
    await expect(findTailscale([missing, fixture.tailscale])).resolves.toBe(fixture.tailscale);
    await expect(findTailscale([missing])).rejects.toThrow("Tailscale is not installed");
  });
  test("a group- or world-writable command is refused, not skipped", async () => {
    const unsafe = join(fixture.root, "unsafe-tailscale");
    await writeFile(unsafe, "#!/bin/sh\n", { mode: 0o700 });
    await chmod(unsafe, 0o722);
    await expect(findTailscale([unsafe, fixture.tailscale])).rejects.toThrow(
      "Tailscale failed or gave an unexpected answer",
    );
  });
  test("status gives this computer's tailnet name and addresses", async () => {
    await expect(tailscaleSelf(fixture.tailscale)).resolves.toStrictEqual({
      name: "laptop",
      addresses: [...TAILNET.self],
    });
  });
  test("a logged-out Tailscale is reported as not running", async () => {
    const stopped = await tailscaleFixture("laptop", "NeedsLogin");
    await expect(tailscaleSelf(stopped.tailscale)).rejects.toThrow(
      "Tailscale is not running or not logged in",
    );
    await rm(stopped.root, { recursive: true, force: true });
  });
  test("whois names a tailnet IP by the first label of its MagicDNS name, lower case", async () => {
    await expect(whoisName(fixture.tailscale, TAILNET.ipOnlyAddress)).resolves.toBe(TAILNET.ipOnly);
    await expect(whoisName(fixture.tailscale, TAILNET.otherAddress)).resolves.toBe(TAILNET.other);
    await expect(whoisName(fixture.tailscale, TAILNET.unknownAddress)).rejects.toThrow(
      `no tailnet computer has the address ${TAILNET.unknownAddress}`,
    );
  });
  test("an IP is kept, a MagicDNS name is resolved once, an unknown name is refused", async () => {
    await expect(resolveHost(fixture.tailscale, "100.64.0.9")).resolves.toBe("100.64.0.9");
    await expect(resolveHost(fixture.tailscale, TAILNET.other)).resolves.toBe(TAILNET.otherAddress);
    await expect(resolveHost(fixture.tailscale, `${TAILNET.other}.tail0000.ts.net`)).resolves.toBe(
      TAILNET.otherAddress,
    );
    await expect(resolveHost(fixture.tailscale, `${TAILNET.other}.tail0000.ts.net.`)).resolves.toBe(
      TAILNET.otherAddress,
    );
    await expect(resolveHost(fixture.tailscale, "nowhere")).rejects.toThrow(
      "no tailnet computer is called nowhere",
    );
  });
});

describe("linking through setup with a fake gateway and tailscale", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  let activate: ReturnType<typeof vi.fn<ActivatePlan>>;

  const supplied = () => ({
    backend: { acquire: async () => fixture.executable },
    description: "TEST",
    tailscale: fixture.tailscale,
  });

  const gateway = async () => decodeGateway(parseJson(await readFile(setupPaths(agent).gateway)));

  async function command(answers: Array<string | undefined>) {
    const ctx = dialog(answers);
    await setupCommand(agent, ctx, activate, supplied());

    return ctx;
  }

  beforeEach(async () => {
    fixture = await tailscaleFixture("laptop");
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    activate = vi.fn<ActivatePlan>();
    await command(["Machine=laptop", "APPLY"]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  const REPLACE =
    "replacing <other computer> with the first label of the other computer's MagicDNS name.";

  test("listening with the other computer left empty shows the placeholder and says to replace it", async () => {
    const linked = await command([LINK, "APPLY"]);
    expect(notices(linked)).toContain("Linked over Tailscale — listening on 100.64.0.1:7443");
    expect(notices(linked)).toContain(REPLACE);
    expect(notices(linked).split("\n")).toContain(
      JSON.stringify(grantInto("laptop", "<other computer>", "local", 7443)),
    );
    const saved = await gateway();
    expect(saved.remote).toStrictEqual({
      endpoint: { mode: "listen", address: "100.64.0.1:7443" },
      tailscale: fixture.tailscale,
    });
    expect(saved.policies).toStrictEqual([
      { machineId: "laptop", scopeId: "local", permissions: ["discover", "push"] },
    ]);
    expect(activate).toHaveBeenCalledTimes(2);
    await grantSample(linked, "listen-blank");
  });
  test("listening with a MagicDNS name names that computer in the grant", async () => {
    const linked = await command([LINK, `Other computer=${TAILNET.other}`, "APPLY"]);
    expect(notices(linked)).toContain("so dev-01 may use sessions here.");
    expect(notices(linked).split("\n")).toContain(
      JSON.stringify(grantInto("laptop", TAILNET.other, "local", 7443)),
    );
    expect(notices(linked)).not.toContain("<other computer>");
    await expect(gateway()).resolves.toMatchObject({
      remote: { endpoint: { mode: "listen", address: "100.64.0.1:7443" } },
    });
    await grantSample(linked, "listen-name");
  });
  test("listening with a tailnet IP names the computer whois reports", async () => {
    const linked = await command([LINK, `Other computer=${TAILNET.ipOnlyAddress}`, "APPLY"]);
    expect(notices(linked)).toContain("so build-box may use sessions here.");
    expect(notices(linked).split("\n")).toContain(
      JSON.stringify(grantInto("laptop", TAILNET.ipOnly, "local", 7443)),
    );
    expect(notices(linked)).not.toContain("<other computer>");
    await grantSample(linked, "listen-ip");
  });
  test("connecting resolves the MagicDNS name to its tailnet IP and names it in the grant", async () => {
    const linked = await command([
      LINK,
      "Connection=Connect to another computer",
      `Other computer=${TAILNET.other}`,
      "Port=7500",
      "APPLY",
    ]);
    expect(notices(linked)).toContain("so dev-01 may use sessions here.");
    expect(notices(linked).split("\n")).toContain(
      JSON.stringify(grantInto("laptop", TAILNET.other, "local", undefined)),
    );
    await expect(gateway()).resolves.toMatchObject({
      remote: { endpoint: { mode: "connect", address: `${TAILNET.otherAddress}:7500` } },
    });
    await grantSample(linked, "connect-name");
  });
  test("connecting by tailnet IP names the computer whois reports", async () => {
    const linked = await command([
      LINK,
      "Connection=Connect to another computer",
      `Other computer=${TAILNET.ipOnlyAddress}`,
      "APPLY",
    ]);
    expect(notices(linked)).toContain("so build-box may use sessions here.");
    expect(notices(linked).split("\n")).toContain(
      JSON.stringify(grantInto("laptop", TAILNET.ipOnly, "local", undefined)),
    );
    expect(notices(linked)).not.toContain("<other computer>");
    await expect(gateway()).resolves.toMatchObject({
      remote: { endpoint: { mode: "connect", address: `${TAILNET.ipOnlyAddress}:7443` } },
    });
    await grantSample(linked, "connect-ip");
  });
  test.each([
    ["Connect to another computer", "connect"],
    ["Listen on this computer", "listen"],
  ])("an IP Tailscale does not know is refused (%s) before anything is saved", async (mode) => {
    const before = await readFile(setupPaths(agent).gateway);
    const linked = await command([
      LINK,
      `Connection=${mode}`,
      `Other computer=${TAILNET.unknownAddress}`,
      "APPLY",
    ]);
    expect(notices(linked)).toContain(
      `Linking failed: no tailnet computer has the address ${TAILNET.unknownAddress}`,
    );
    await expect(readFile(setupPaths(agent).gateway)).resolves.toStrictEqual(before);
  });
  test("connecting to this computer's own address is refused before anything is saved", async () => {
    const before = await readFile(setupPaths(agent).gateway);
    const linked = await command([
      LINK,
      "Connection=Connect to another computer",
      `Other computer=${TAILNET.self[0]}`,
      "APPLY",
    ]);
    expect(notices(linked)).toContain("Linking failed: that address is this computer");
    await expect(readFile(setupPaths(agent).gateway)).resolves.toStrictEqual(before);
  });
  test("a machine name that differs from the tailnet name is refused with the fix", async () => {
    await rm(agent, { recursive: true, force: true });
    await command(["Machine=desk", "APPLY"]);
    const linked = await command([LINK, "APPLY"]);
    expect(notices(linked)).toContain(
      "this computer's tailnet name is laptop but its machine name is desk",
    );
    expect(notices(linked)).toContain("Change Machine to laptop");
    await expect(gateway()).resolves.not.toHaveProperty("remote");
  });
  test("removing the link keeps local sessions and drops only the endpoint", async () => {
    await command([LINK, "APPLY"]);
    const removed = await command(["Remove the remote link", "APPLY"]);
    expect(notices(removed)).toContain("Remote link removed");
    await expect(gateway()).resolves.not.toHaveProperty("remote");
  });
});

describe("a stopped Tailscale", () => {
  test("linking says Tailscale is not running and saves nothing", async () => {
    const fixture = await tailscaleFixture("laptop", "Stopped");
    vi.stubEnv("HOME", fixture.root);
    const agent = join(fixture.root, "agent");
    const supplied = {
      backend: { acquire: async () => fixture.executable },
      description: "TEST",
      tailscale: fixture.tailscale,
    };
    const activate = vi.fn<ActivatePlan>();
    await setupCommand(agent, dialog(["Machine=laptop", "APPLY"]), activate, supplied);
    const linked = dialog([LINK, "APPLY"]);
    await setupCommand(agent, linked, activate, supplied);
    expect(notices(linked)).toContain(
      "Linking failed: Tailscale is not running or not logged in. Start Tailscale and log in",
    );
    const saved = decodeGateway(parseJson(await readFile(setupPaths(agent).gateway)));
    expect(saved).not.toHaveProperty("remote");
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });
});

describe("doctor and status from the gateway's diagnosis", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await tailscaleFixture("mut1ny");
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
    const plan = localPlan(defaultChoices("laptop"), setupPaths(agent).socket);
    const linked = linkedPlan(
      plan,
      { mode: "connect", address: "100.64.0.2:7443" },
      fixture.tailscale,
    );
    await applyLocal(agent, linked, { acquire: async () => fixture.executable }, () => undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function diagnosed(remote: DiagnosedRemote) {
    await writeFile(fixture.diagnose, JSON.stringify({ version: 1, machineId: "laptop", remote }));

    return remoteRow(await doctorReport(agent));
  }

  const configured = {
    state: "configured",
    trust: "tailscale",
    endpoint: { mode: "connect", address: "100.64.0.2:7443" },
    self: { name: "laptop", stableId: "n1", addresses: ["100.64.0.1"] },
  };

  test("a connector shows this computer, the endpoint and what the peer may do here", async () => {
    const row = await diagnosed({
      ...configured,
      peer: {
        name: "dev-01",
        stableId: "n2",
        tags: ["tag:dev"],
        allow: [{ scope: "local", actions: ["discover", "reply"] }],
      },
    });
    expect(row).toStrictEqual({
      label: "Remote link",
      value:
        "Tailscale: this computer is laptop. Connecting to 100.64.0.2:7443. Peer dev-01 (StableID n2, tags tag:dev) may discover, reply in local here. The live link is not checked here.",
      level: "ok",
    });
    const status = await remoteStatus(agent);
    expect(status).toBe(`✓ Remote link: ${String(row?.value)}`);
    await expect(`${String(status)}\n`).toMatchFileSnapshot(
      "__snapshots__/onboarding-tailscale/doctor-peer-tagged.txt",
    );
  });
  test("an untagged peer with several grants shows its StableID and no tags", async () => {
    const row = await diagnosed({
      ...configured,
      peer: {
        name: "desk",
        stableId: "nDesk7CNTRL",
        tags: [],
        allow: [
          { scope: "local", actions: ["discover"] },
          { scope: "work", actions: ["push", "reply"] },
        ],
      },
    });
    expect(row?.value).toBe(
      "Tailscale: this computer is laptop. Connecting to 100.64.0.2:7443. Peer desk (StableID nDesk7CNTRL, no tags) may discover in local; push, reply in work here. The live link is not checked here.",
    );
    await expect(`${String(await remoteStatus(agent))}\n`).toMatchFileSnapshot(
      "__snapshots__/onboarding-tailscale/doctor-peer-untagged.txt",
    );
  });
  test("a peer with several tags lists them all", async () => {
    const row = await diagnosed({
      ...configured,
      peer: { name: "dev-01", stableId: "n2", tags: ["tag:dev", "tag:ci"], allow: [] },
    });
    expect(row?.value).toContain(
      "Peer dev-01 (StableID n2, tags tag:dev, tag:ci) may do nothing here yet; add a grant for it to your tailnet policy",
    );
    await expect(`${String(await remoteStatus(agent))}\n`).toMatchFileSnapshot(
      "__snapshots__/onboarding-tailscale/doctor-peer-ungranted.txt",
    );
  });
  test("a diagnosis whose peer lacks a StableID is not trusted", async () => {
    const row = await diagnosed({
      ...configured,
      peer: { name: "dev-01", tags: [], allow: [] },
    });
    expect(row?.level).toBe("warn");
    expect(row?.value).toContain("Couldn't check the remote setup files");
  });
  test("a peer with no grant is a warning that names the tailnet policy", async () => {
    const row = await diagnosed({
      ...configured,
      peer: { name: "dev-01", stableId: "n2", tags: [], allow: [] },
    });
    expect(row?.level).toBe("warn");
    expect(row?.value).toContain("Peer dev-01 (StableID n2, no tags) may do nothing here yet");
  });
  test.each([
    ["tailscale-missing", "Tailscale is not installed on this computer. Install Tailscale"],
    ["tailscale-not-running", "Tailscale is not running or not logged in. Start Tailscale"],
    ["tailscale-error", "Tailscale failed or gave an unexpected answer. Run tailscale status"],
    ["not-tailnet-address", "The link address is not a usable tailnet computer. Link again"],
  ])("degraded %s is one plain sentence with one next step", async (reason, text) => {
    const row = await diagnosed({ state: "degraded", reason });
    expect(row?.level).toBe("error");
    expect(row?.value).toContain(text);
    expect(row?.value).toContain("This machine still works locally.");
  });
  test.each([
    ["native", async () => remoteRow(await doctorReport(agent))],
    [
      "configured report",
      async () =>
        diagnosed({
          ...configured,
          self: { ...configured.self, name: "mut1ny" },
          peer: { name: "dev-01", stableId: "nDev", tags: ["tag:dev"], allow: [] },
        }),
    ],
    [
      "configured listener report",
      async () =>
        diagnosed({
          ...configured,
          endpoint: { mode: "listen", address: `${TAILNET.self[0]}:7443` },
          self: { ...configured.self, name: "mut1ny" },
        }),
    ],
    [
      "own-name report",
      async () =>
        diagnosed({
          state: "degraded",
          reason: "own-name",
          self: { ...configured.self, name: "mut1ny" },
        }),
    ],
  ] as const)(
    "a renamed tailnet node shows both names and the existing fix in doctor and setup (%s)",
    async (_source, report) => {
      const value =
        "this computer's tailnet name is mut1ny but its machine name is laptop. Change Machine to mut1ny in Setup, or rename this computer in Tailscale, then link again. This machine still works locally.";
      await expect(report()).resolves.toStrictEqual({
        label: "Remote link",
        value,
        level: "error",
      });
      await expect(remoteStatus(agent)).resolves.toBe(`✗ Remote link: ${value}`);
    },
  );
  test("an unknown degraded reason is shown, not hidden", async () => {
    const row = await diagnosed({ state: "degraded", reason: "future-reason" });
    expect(row?.value).toContain("Needs attention (future-reason)");
  });
});

describe("migrating a retired certificate or key link", () => {
  let fixture: Awaited<ReturnType<typeof tailscaleFixture>>;
  let agent: string;
  beforeEach(async () => {
    fixture = await tailscaleFixture("laptop");
    vi.stubEnv("HOME", fixture.root);
    agent = join(fixture.root, "agent");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture.root, { recursive: true, force: true });
  });

  async function retiredSetup() {
    const paths = setupPaths(agent);
    const plan = localPlan(defaultChoices("laptop"), paths.socket);
    const backend = { acquire: async () => fixture.executable };
    const setup = await applyLocal(agent, plan, backend, () => undefined);
    const keys = join(paths.directory, "keys");
    await mkdir(keys, { mode: 0o700 });
    await writeFile(join(keys, "gateway-key.der"), "old key");
    const grant = { machineId: "dev-01", scopeId: "local", permissions: ["discover", "push"] };

    const gateway = `${JSON.stringify(
      {
        ...plan.gateway,
        policies: [
          ...plan.gateway.policies.map((policy) => ({ ...policy, direction: "outgoing" })),
          { ...grant, direction: "outgoing" },
          { ...grant, direction: "incoming" },
        ],
        remote: {
          machineId: "dev-01",
          endpoint: { mode: "connect", address: "100.64.0.2:7443" },
          privateKey: join(keys, "gateway-key.der"),
          peerPublicKey: "ab".repeat(32),
        },
      },
      null,
      2,
    )}\n`;

    const adapter = `${JSON.stringify({ ...plan.adapter, policies: [...plan.adapter.policies, grant] }, null, 2)}\n`;
    await writeFile(paths.gateway, gateway);
    await writeFile(paths.adapter, adapter);
    await writeFile(
      paths.metadata,
      `${JSON.stringify({ ...setup, adapterSha256: digest(adapter), gatewaySha256: digest(gateway) }, null, 2)}\n`,
    );

    return { paths, keys };
  }

  test("setup says the link is retired, links again over Tailscale and keeps the old files", async () => {
    const { paths, keys } = await retiredSetup();
    const supplied = {
      backend: { acquire: async () => fixture.executable },
      description: "TEST",
      tailscale: fixture.tailscale,
    };
    const activate = vi.fn<ActivatePlan>();
    const shown = dialog([undefined, undefined]);
    await setupCommand(agent, shown, activate, supplied);
    expect(titles(shown)).toContain(
      "This link uses retired certificates or keys. Link again over Tailscale.",
    );
    expect(titles(shown)).toContain("can be deleted");
    const retired = remoteRow(await doctorReport(agent));
    expect(retired?.level).toBe("error");
    expect(retired?.value).toContain("Link again over Tailscale");

    const linked = dialog([LINK, "APPLY"]);
    await setupCommand(agent, linked, activate, supplied);
    expect(notices(linked)).toContain("Linked over Tailscale");
    const saved = decodeGateway(parseJson(await readFile(paths.gateway)));
    expect(saved.remote).toStrictEqual({
      endpoint: { mode: "listen", address: "100.64.0.1:7443" },
      tailscale: fixture.tailscale,
    });
    expect(saved.policies).toStrictEqual([
      { machineId: "laptop", scopeId: "local", permissions: ["discover", "push"] },
    ]);
    await expect(readFile(join(keys, "gateway-key.der"), "utf8")).resolves.toBe("old key");
  });
});
