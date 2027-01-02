import { readFile, writeFile, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Hegel } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { propertySettings } from "../../../../test-support/hegel-settings.js";
import { doctorReport, remoteStatus } from "../../onboarding/doctor.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { extensionHost, gatewayStub, sandbox, seedManaged } from "./support.js";

const unavailable = "Couldn't check the remote setup files. Run /peers setup to review them.";
const retired =
  "This link uses retired certificates or keys. Link again over Tailscale: Run /peers setup › Link a remote computer. This machine still works locally.";

const rows: Record<
  SavedKind,
  { level: string; value: string; technical: string; allowed: ReadonlyArray<string> }
> = {
  unmanaged: {
    level: "ok",
    value: "Not managed by setup (you run the gateway yourself)",
    technical: "you run the gateway yourself, so doctor does not check it",
    allowed: [],
  },
  changed: {
    level: "warn",
    value: unavailable,
    technical: "The local connection is separate",
    allowed: [],
  },
  retired: {
    level: "error",
    value: retired,
    technical: "the gateway was not asked",
    allowed: ["--version"],
  },
};

type SavedKind = "unmanaged" | "changed" | "retired";
const kinds: ReadonlyArray<SavedKind> = ["unmanaged", "changed", "retired"];
const linkStates = [undefined, "up", "down"];

const privateCases = kinds.flatMap((kind, i) =>
  linkStates.map((state, j) => ({
    kind,
    state,
    serial: ((i + j) % 3) * 32_767 + 1,
  })),
);

type Box = Awaited<ReturnType<typeof sandbox>>;
type Stub = Awaited<ReturnType<typeof gatewayStub>>;

function liveLinks(machineId: string, state: string | undefined) {
  return state === undefined ? [] : [{ machineId, state }];
}

async function privateGateway(box: Box, stub: Stub, kind: SavedKind, serial: number) {
  const plan = localPlan(defaultChoices("laptop"), join(box.root, "s"));
  const peer = `peer-${String(serial)}`;
  const address = `100.64.0.2:${String(serial)}`;
  const key = join(box.root, "private-old-key-marker");
  const gateway = {
    ...plan.gateway,
    remote: {
      machineId: peer,
      endpoint: { mode: "connect" as const, address },
      privateKey: key,
      peerPublicKey: "f".repeat(64),
    },
  };
  const adapterPath = join(box.agentDir, "pi-peers.json");
  const gatewayPath = join(box.agentDir, "pi-peers", "gateway.json");
  if (kind === "unmanaged") {
    await mkdir(join(box.agentDir, "pi-peers"), { recursive: true });
    await writeFile(adapterPath, JSON.stringify(plan.adapter));
    await writeFile(gatewayPath, JSON.stringify(gateway));
  } else {
    await seedManaged(box, stub.executable, { plan: { ...plan, gateway } });
    if (kind === "changed") {
      await writeFile(stub.executable, "\n", { flag: "a" });
    }
  }
  return { adapterPath, gatewayPath, peer, address, key, gateway };
}

const localSuffix = (reason: string) =>
  reason === "future-reason" ? "." : ". This machine still works locally.";

function unexpectedCalls(stub: Stub, allowed: ReadonlyArray<string>) {
  return stub.calls().filter(([arg]) => !allowed.includes(arg ?? ""));
}

async function expectPrivateRemote(
  box: Box,
  kind: SavedKind,
  state: string | undefined,
  serial: number,
) {
  const stub = await gatewayStub(box);
  const { adapterPath, gatewayPath, peer, address, key, gateway } = await privateGateway(
    box,
    stub,
    kind,
    serial,
  );
  const files = [adapterPath, gatewayPath, stub.executable];
  const before = await Promise.all(files.map(async (path) => readFile(path)));
  const report = await doctorReport(box.agentDir, {
    liveLinks: liveLinks(peer, state),
  });
  const row = report.rows.find(({ label }) => label === "Remote link");
  const local = report.rows.find(({ label }) => label === "Gateway");
  expect(local?.level).toBe("warn");
  expect(local?.value).toMatch(/^Not running\./u);
  const { level, value, technical, allowed } = rows[kind];
  expect(row).toStrictEqual({ label: "Remote link", level, value });
  expect(report.technical.join("\n")).toContain(technical);
  for (const secret of [peer, address, key, "StableID", gateway.remote.peerPublicKey]) {
    expect(JSON.stringify(report)).not.toContain(secret);
  }
  expect(unexpectedCalls(stub, allowed)).toStrictEqual([]);
  await expect(Promise.all(files.map(async (path) => readFile(path)))).resolves.toStrictEqual(
    before,
  );
}

function corruptPeer<T extends { name: string; stableId: string; tags: ReadonlyArray<string> }>(
  peer: T,
  field: "name" | "stableId" | "tag",
  prefix: string,
  suffix: string,
) {
  const wrap = (value: string) => `${prefix}${value}${suffix}`;
  return {
    ...peer,
    ...{
      name: { name: wrap(peer.name) },
      stableId: { stableId: wrap(peer.stableId) },
      tag: { tags: peer.tags.map(wrap) },
    }[field],
  };
}

describe("Remote", () => {
  test.each(privateCases)(
    "$kind saved files do not disclose remote details or trust a $state live link",
    async ({ kind, state, serial }) => {
      await expectPrivateRemote(await sandbox(), kind, state, serial);
    },
  );

  test("non-authoritative remote diagnostics keep generated peer and endpoint values private", async () => {
    await new Hegel(async (tc) => {
      const kind = tc.draw(sampledFrom(kinds), "saved state");
      const state = tc.draw(sampledFrom(linkStates), "live link");
      const serial = tc.draw(integers({ minValue: 1, maxValue: 65_535 }), "peer and port number");
      const box = await sandbox();
      try {
        await expectPrivateRemote(box, kind, state, serial);
      } finally {
        await box.close();
      }
    })
      .settings(propertySettings(12))
      .run();
  });

  const firstAddress = "100.64.0.2:7443";
  const configured = {
    state: "configured",
    trust: "tailscale",
    self: { name: "laptop" },
    endpoint: { mode: "connect", address: firstAddress },
    peer: {
      name: "dev-01",
      stableId: "n2",
      tags: ["tag:dev"],
      allow: [{ scope: "local", actions: ["discover", "reply"] }],
    },
  };
  const start = `Tailscale: this computer is laptop. Connecting to ${firstAddress}. `;
  const who = "Peer dev-01 (StableID n2, tags tag:dev)";
  const liveUnchecked = "The live link is not checked here.";

  test("configured remote status names the endpoint, grant and StableID in Doctor and status", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, {
      diagnose: { stdout: JSON.stringify({ version: 1, machineId: "laptop", remote: configured }) },
    });
    const { paths } = await seedManaged(box, stub.executable);
    const files = [paths.adapter, paths.gateway, paths.metadata, paths.installed];
    const before = await Promise.all(files.map(async (path) => readFile(path)));
    const expected = `${start}${who} may discover, reply in local here. ${liveUnchecked}`;
    const report = await doctorReport(box.agentDir);
    expect(report.rows.slice(-3).map(({ label, level }) => [label, level])).toStrictEqual([
      ["Permissions", "ok"],
      ["Remote link", "ok"],
      ["Saved files", "ok"],
    ]);
    expect(report.rows.at(-2)?.value).toBe(expected);
    const host = extensionHost(box);
    await host.command("status");
    const { message } = await host.notifications.at(0);
    expect(message.split("\n").at(-1)).toBe(`✓ Remote link: ${expected}`);
    expect(stub.calls().filter(([arg]) => arg === "--diagnose")).toStrictEqual([
      ["--diagnose", paths.gateway],
      ["--diagnose", paths.gateway],
    ]);
    expect(unexpectedCalls(stub, ["--diagnose", "--version"])).toStrictEqual([]);
    await expect(Promise.all(files.map(async (path) => readFile(path)))).resolves.toStrictEqual(
      before,
    );
  });

  test.each(["name", "stableId", "tag"] as const)(
    "Doctor rejects a configured snapshot with junk before or after a valid %s",
    async (field) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const { paths } = await seedManaged(box, stub.executable);
      const bytes = await readFile(paths.gateway);
      for (const [before, after] of [
        ["!", ""],
        ["", "!"],
      ] as const) {
        const peer = corruptPeer(configured.peer, field, before, after);
        await stub.configure({
          diagnose: { stdout: JSON.stringify({ version: 1, remote: { ...configured, peer } }) },
        });
        const report = await doctorReport(box.agentDir);
        expect(report.rows.find(({ label }) => label === "Remote link")).toMatchObject({
          level: "warn",
          value: unavailable,
        });
        expect(JSON.stringify(report)).not.toContain("StableID");
      }
      await expect(readFile(paths.gateway)).resolves.toStrictEqual(bytes);
    },
  );

  test("Doctor distinguishes two live peers and labels an omitted self name unknown", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box, {
      diagnose: {
        stdout: JSON.stringify({
          version: 1,
          remote: { ...configured, self: undefined, peer: undefined },
        }),
      },
    });
    await seedManaged(box, stub.executable);
    const report = await doctorReport(box.agentDir, {
      liveLinks: [
        { machineId: "desk", state: "up" },
        { machineId: "laptop", state: "down" },
      ],
    });
    const remote = report.rows.find(({ label }) => label === "Remote link");
    expect(remote?.level).toBe("warn");
    expect(remote?.value).toContain("this computer is unknown");
    expect(remote?.value).toContain("Live link: desk up, laptop down (from this session)");
  });

  type PrivateConfig = Awaited<ReturnType<typeof privateGateway>>["gateway"];
  test.each([
    {
      kind: "changed",
      change: async (path: string, gateway: PrivateConfig) =>
        writeFile(path, JSON.stringify({ ...gateway, remote: { endpoint: configured.endpoint } })),
    },
    {
      kind: "retired",
      change: async (path: string, gateway: PrivateConfig) =>
        writeFile(path, JSON.stringify(gateway)),
    },
    { kind: "missing", change: unlink },
  ])(
    "Doctor and status do not diagnose or disclose a $kind unverified gateway.json",
    async ({ change }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, {
        diagnose: { stdout: JSON.stringify({ version: 1, remote: configured }) },
      });
      const { gatewayPath, gateway } = await privateGateway(box, stub, "retired", 7443);
      await change(gatewayPath, gateway);

      const report = await doctorReport(box.agentDir);
      const status = await remoteStatus(box.agentDir);
      expect(unexpectedCalls(stub, ["--version"])).toStrictEqual([]);
      expect(status).toBe(`! Remote link: ${unavailable}`);
      expect(report.rows.find(({ label }) => label === "Remote link")).toStrictEqual({
        label: "Remote link",
        level: "warn",
        value: unavailable,
      });
      expect(report.rows.find(({ label }) => label === "Setup files")?.value).toContain(
        gatewayPath,
      );
      expect(report.technical).toContain(
        "Remote config snapshot unavailable: the setup files could not be read. The local connection is separate.",
      );
      expect(JSON.stringify(report)).not.toMatch(/100\.64\.0\.2|StableID|retired-certificates/u);
    },
  );

  const configuredCases = [
    {
      name: "ordered grants and no tags",
      peer: {
        name: "desk",
        stableId: "nDesk7CNTRL",
        tags: [],
        allow: [
          { scope: "local", actions: ["discover"] },
          { scope: "work", actions: ["push", "reply"] },
        ],
      },
      level: "ok",
      value: `${start}Peer desk (StableID nDesk7CNTRL, no tags) may discover in local; push, reply in work here. ${liveUnchecked}`,
    },
    {
      name: "all tags",
      peer: { ...configured.peer, tags: ["tag:dev", "tag:ci"] },
      level: "ok",
      value: `${start}Peer dev-01 (StableID n2, tags tag:dev, tag:ci) may discover, reply in local here. ${liveUnchecked}`,
    },
    {
      name: "empty grant",
      peer: { ...configured.peer, allow: [] },
      level: "warn",
      value: `${start}${who} may do nothing here yet; add a grant for it to your tailnet policy. ${liveUnchecked}`,
    },
    {
      name: "missing StableID",
      peer: { ...configured.peer, stableId: undefined },
      level: "warn",
      value: unavailable,
    },
    {
      name: "live up",
      peer: configured.peer,
      live: "up",
      level: "ok",
      value: `${start}${who} may discover, reply in local here. Live link: dev-01 up (from this session).`,
    },
    {
      name: "live down",
      peer: configured.peer,
      live: "down",
      level: "warn",
      value: `${start}${who} may discover, reply in local here. Live link: dev-01 down (from this session).`,
    },
  ];

  test.each(configuredCases)(
    "reports a configured snapshot with $name",
    async ({ peer, live, level, value }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, {
        diagnose: { stdout: JSON.stringify({ version: 1, remote: { ...configured, peer } }) },
      });
      await seedManaged(box, stub.executable);
      const report = await doctorReport(box.agentDir, {
        liveLinks: liveLinks("dev-01", live),
      });
      expect(report.rows.at(-2)).toStrictEqual({ label: "Remote link", level, value });
      expect(report.ok).toBe(true);
      expect(JSON.stringify(report).includes(`Peer ${peer.name} (`)).toBe(
        peer.stableId !== undefined,
      );
    },
  );

  test.each([
    [
      "tailscale-missing",
      "Tailscale is not installed on this computer. Install Tailscale, or set remote.tailscale in gateway.json to its absolute path",
    ],
    [
      "tailscale-not-running",
      "Tailscale is not running or not logged in. Start Tailscale and log in",
    ],
    [
      "tailscale-error",
      "Tailscale failed or gave an unexpected answer. Run tailscale status and fix what it reports",
    ],
    [
      "not-tailnet-address",
      "The link address is not a usable tailnet computer. Link again: listen on this computer's tailnet IP, or connect to another tailnet computer",
    ],
    [
      "future-reason",
      "Needs attention (future-reason). Run /peers setup › Link a remote computer to check it; this machine still works locally",
    ],
  ] as const)(
    "reports a degraded %s snapshot as a remote error without hiding the remedy",
    async (reason, value) => {
      const box = await sandbox();
      const stub = await gatewayStub(box, {
        diagnose: { stdout: JSON.stringify({ version: 1, remote: { state: "degraded", reason } }) },
      });
      await seedManaged(box, stub.executable);
      const expected = `${value}${localSuffix(reason)}`;
      const report = await doctorReport(box.agentDir);
      expect(report.rows.at(-2)).toStrictEqual({
        label: "Remote link",
        level: "error",
        value: expected,
      });
      expect(report.ok).toBe(false);
      await expect(remoteStatus(box.agentDir)).resolves.toBe(`✗ Remote link: ${expected}`);
    },
  );

  test("a disabled saved remote reports local-only instead of an availability error", async () => {
    const box = await sandbox();
    const stub = await gatewayStub(box);
    await seedManaged(box, stub.executable);
    const report = await doctorReport(box.agentDir);
    expect(report.rows.at(-2)).toStrictEqual({
      label: "Remote link",
      level: "ok",
      value: "None (this machine only)",
    });
  });
});
