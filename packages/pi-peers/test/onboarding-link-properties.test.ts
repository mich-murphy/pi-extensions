import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, fromRegex, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { mkdtempSocket } from "../../../test-support/socket-temp-dir.js";
import type { Permission } from "../adapter/config.js";
import { setupPaths } from "../onboarding/backend.js";
import { doctorReport } from "../onboarding/doctor.js";
import { gatewayEnvironment } from "../onboarding/managed.js";
import { remoteDraft, remoteGate } from "../onboarding/menu/remote-form.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { LocalPlan } from "../onboarding/plan.js";
import { joinAddress, linkedPlan, unlinkedPlan } from "../onboarding/remote.js";
import type { ActivatePlan } from "../onboarding/route.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";
import { tailscaleSelf } from "../onboarding/tailscale.js";
import { nativePropertySettings } from "./native-property-settings.js";
import {
  builtGateway,
  dialog,
  noPins,
  seedManagedFixture,
  setupCommand,
} from "./onboarding-fixtures.js";

const families = ["IPv4", "IPv6"] as const;
const modes = ["connect", "listen"] as const;
const localGrants: ReadonlyArray<ReadonlyArray<Permission>> = [
  [],
  ["discover"],
  ["push"],
  ["discover", "push"],
];
const reach = [
  ...families,
  ...modes,
  "old remote policies",
  "no local grants",
  "first port",
  "last port",
] as const;

function drawLink(tc: TestCase) {
  const mode = tc.draw(sampledFrom(modes));
  const family = tc.draw(sampledFrom(families));
  const serial = tc.draw(integers({ minValue: 2, maxValue: 254 }));
  const port = tc.draw(
    sampledFrom([1, 65_535, tc.draw(integers({ minValue: 2, maxValue: 65_534 }))]),
  );
  const oldPolicies = tc.draw(booleans());
  const permissions = tc.draw(sampledFrom(localGrants));
  const ip =
    family === "IPv4" ? `100.64.0.${String(serial)}` : `fd7a:115c:a1e0::${serial.toString(16)}`;
  const machineId = `desk-${String(serial)}`;
  const plan = localPlan(
    { ...defaultChoices(machineId), scopeId: `work-${String(serial)}`, permissions },
    "/private/peers.sock",
  );
  tc.note(
    `${mode}; ${family}; ${ip}:${String(port)}; ${permissions.join(",")}; old policies ${String(oldPolicies)}`,
  );
  return { mode, family, ip, port, oldPolicies, plan };
}

type Link = ReturnType<typeof drawLink>;

function oldPlan(plan: LocalPlan): LocalPlan {
  const remote = {
    machineId: "previous-peer",
    scopeId: plan.choices.scopeId,
    permissions: ["push"] as const,
  };
  return {
    ...plan,
    adapter: { ...plan.adapter, policies: [remote, ...plan.adapter.policies] },
    gateway: {
      ...plan.gateway,
      policies: [
        ...plan.gateway.policies.map((policy) => ({ ...policy, direction: "outgoing" as const })),
        { ...remote, direction: "incoming" },
      ],
    },
  };
}

function markLink(input: Link, hit: (label: (typeof reach)[number]) => void) {
  hit(input.family);
  hit(input.mode);
  if (input.oldPolicies) {
    hit("old remote policies");
  }
  if (input.plan.choices.permissions.length === 0) {
    hit("no local grants");
  }
  if (input.port === 1) {
    hit("first port");
  }
  if (input.port === 65_535) {
    hit("last port");
  }
}

function projection(input: Link) {
  const { mode, ip, port, plan } = input;
  const loaded = input.oldPolicies ? oldPlan(plan) : plan;
  const endpoint = { mode, address: joinAddress(ip, port) };
  const linked = linkedPlan(loaded, endpoint, "/opt/selected-tailscale");
  const withOldPolicies = {
    ...linked,
    gateway: { ...linked.gateway, policies: loaded.gateway.policies },
    adapter: loaded.adapter,
  };
  return {
    linked,
    reloaded: decodeGateway(parseJson(JSON.stringify(linked.gateway))),
    unlinked: unlinkedPlan(withOldPolicies),
  };
}

function expectedLink(input: Link) {
  const { ip, family, mode, port } = input;
  const hostPort = family === "IPv6" ? `[${ip}]` : ip;
  return {
    gateway: {
      ...input.plan.gateway,
      remote: {
        endpoint: { mode, address: `${hostPort}:${String(port)}` },
        tailscale: "/opt/selected-tailscale",
      },
    },
    intent: { mode, host: mode === "connect" ? ip : "", port },
  };
}

describe("saved remote link plans", () => {
  test("a saved address can reopen setup while unlink keeps local participation", async () => {
    await reachRun(propertySettings(100), reach, (tc, hit) => {
      const input = drawLink(tc);
      const { linked, reloaded, unlinked } = projection(input);
      const expected = expectedLink(input);
      expect(linked.adapter).toStrictEqual(input.plan.adapter);
      expect(reloaded).toStrictEqual(expected.gateway);
      expect(remoteGate(remoteDraft(reloaded.remote?.endpoint))).toStrictEqual({
        kind: "ready",
        value: expected.intent,
      });
      expect(unlinked).toStrictEqual(input.plan);
      markLink(input, hit);
    });
  });
});

function notices(ctx: ReturnType<typeof dialog>): string {
  return vi
    .mocked(ctx.ui.notify)
    .mock.calls.map(([message]) => message)
    .join("\n");
}

const bindings = [
  "equal",
  "different",
  "uppercase",
  "trailing dot",
  "punycode mismatch",
  "too long",
] as const;
type Binding = (typeof bindings)[number];

function bindingCase(tc: TestCase, forms: ReadonlyArray<Binding>) {
  const form = tc.draw(sampledFrom(forms));
  const identifiers = fromRegex("[a-z][a-z0-9-]{0,31}");
  const machine = tc.draw(identifiers);
  const peer = tc.draw(identifiers);
  const alternate = peer === "a" ? "b" : "a";
  const different = peer === machine ? alternate : peer;
  const encoded = `xn--${different.slice(0, 28)}`;
  const choices = {
    equal: machine,
    different,
    uppercase: machine.toUpperCase(),
    "trailing dot": `${machine}.`,
    "punycode mismatch": encoded === machine ? "xn--bcher-kva" : encoded,
    "too long": machine.padEnd(33, "z"),
  };
  const tailnet = choices[form];
  tc.note(JSON.stringify({ form, machine, tailnet }));

  return { form, machine, tailnet };
}

type Names = ReturnType<typeof bindingCase>;
type NameFixture = { root: string; agent: string; tailscale: string };

const bindingBackend = { acquire: async () => builtGateway };
const bindingEndpoint = { mode: "listen", address: "100.64.0.1:7443" } as const;

async function exerciseNames(
  names: Names,
  check: (fixture: NameFixture, names: Names) => Promise<void>,
): Promise<void> {
  const root = await mkdtempSocket("pn-");
  vi.stubEnv("HOME", root);
  const agent = join(root, "agent");
  const tailscale = join(root, "tailscale");
  try {
    const status = JSON.stringify({
      BackendState: "Running",
      MagicDNSSuffix: "test.ts.net",
      Self: { ID: "nSelf", DNSName: `${names.tailnet}.test.ts.net.`, TailscaleIPs: ["100.64.0.1"] },
    });
    await writeFile(tailscale, `#!/bin/sh\nprintf '%s\\n' '${status}'\n`, { mode: 0o700 });
    await check({ root, agent, tailscale }, names);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

function bindingPlan(agent: string, machine: string): LocalPlan {
  return localPlan({ ...defaultChoices(machine), machineId: machine }, setupPaths(agent).socket);
}

async function assertSetupBinds(
  { agent, tailscale }: NameFixture,
  { machine, tailnet, form }: Names,
): Promise<void> {
  const plan = bindingPlan(agent, machine);
  await seedManagedFixture(agent, plan, builtGateway);
  const ctx = dialog(["Link a remote computer", "APPLY"]);
  const activate = vi.fn<ActivatePlan>();
  await setupCommand(
    agent,
    ctx,
    activate,
    { backend: bindingBackend, description: "Generated own-name fixture", tailscale },
    undefined,
    noPins,
  );
  const gateway = decodeGateway(parseJson(await readFile(setupPaths(agent).gateway)));

  if (machine === tailnet) {
    expect(gateway.remote).toStrictEqual({ endpoint: bindingEndpoint, tailscale });
    expect(notices(ctx)).toContain("Linked over Tailscale");
  } else {
    expect(gateway).toStrictEqual(plan.gateway);
    expect(activate).not.toHaveBeenCalled();
    expect(notices(ctx)).toContain(
      form === "trailing dot"
        ? "Tailscale failed or gave an unexpected answer"
        : `tailnet name is ${tailnet} but its machine name is ${machine}`,
    );
  }
}

const execute = promisify(execFile);

async function nativeDiagnosis({ root, agent, tailscale }: NameFixture, machine: string) {
  const { gateway } = linkedPlan(bindingPlan(agent, machine), bindingEndpoint, tailscale);
  const config = join(root, "gateway.json");
  await writeFile(config, JSON.stringify(gateway), { mode: 0o600 });
  const { stdout } = await execute(builtGateway, ["--diagnose", config], {
    timeout: 5000,
    maxBuffer: 16_384,
    env: gatewayEnvironment(),
  });
  return parseJson(stdout);
}

function expectDiagnosticField(report: unknown, path: string, value: string | undefined): void {
  if (value === undefined) {
    expect(report).not.toHaveProperty(path);
  } else {
    expect(report).toHaveProperty(path, value);
  }
}

async function assertNativeBinds(
  fixture: NameFixture,
  { machine, tailnet, form }: Names,
): Promise<void> {
  const report = await nativeDiagnosis(fixture, machine);
  const invalid = form === "trailing dot";
  const validReason = machine === tailnet ? undefined : "own-name";
  expect(report).toMatchObject({
    version: 1,
    machineId: machine,
    remote: { state: machine === tailnet ? "configured" : "degraded" },
  });
  expectDiagnosticField(report, "remote.self.name", invalid ? undefined : tailnet);
  expectDiagnosticField(report, "remote.reason", invalid ? "tailscale-error" : validReason);
}

async function assertDoctorBinds(
  fixture: NameFixture,
  { machine, tailnet, form }: Names,
): Promise<void> {
  const { agent, tailscale } = fixture;
  const plan = linkedPlan(bindingPlan(agent, machine), bindingEndpoint, tailscale);
  await seedManagedFixture(agent, plan, builtGateway);
  const report = await doctorReport(agent);
  const row = report.rows.find((entry) => entry.label === "Remote link");
  expect(row?.level).toBe(machine === tailnet ? "ok" : "error");
  const message =
    form === "trailing dot"
      ? "Tailscale failed or gave an unexpected answer"
      : `tailnet name is ${tailnet} but its machine name is ${machine}`;
  expect(row?.value).toContain(machine === tailnet ? `this computer is ${machine}` : message);
}

const bindingProperties = [
  ["Setup only saves a link for the exact tailnet label", bindings, assertSetupBinds],
  [
    "native diagnose only configures a link for the exact tailnet label",
    bindings,
    assertNativeBinds,
  ],
  ["Doctor clears equal names and names both mismatched identities", bindings, assertDoctorBinds],
] as const;

const bindingSettings = nativePropertySettings(12);
const bindingReach =
  (bindingSettings.testCases ?? 0) >= 60 ? bindings : (["equal", "different"] as const);

describe("generated Tailscale name binding", () => {
  test.each(bindingProperties)(
    "%s",
    { timeout: propertyTimeout(75_000, 60) },
    async (_name, forms, check) => {
      const observed = await reachRun(bindingSettings, bindingReach, async (tc, hit) => {
        const names = bindingCase(tc, forms);
        await exerciseNames(names, check);
        hit(names.form);
      });
      expect(observed.size).toBeGreaterThanOrEqual(bindingReach.length);
    },
  );
});

const shapes = ["present", "missing", "null", "empty", "stale"] as const;
const labelForms = ["lowercase", "uppercase", "long", "trailing dot"] as const;
const nodeForms = [
  "valid",
  "missing ID",
  "null ID",
  "empty ID",
  "missing addresses",
  "null addresses",
  "empty addresses",
  "mixed addresses",
] as const;

function projected<T>(shape: (typeof shapes)[number], value: T, empty: T, stale: T) {
  const choices = { present: value, missing: undefined, null: null, empty, stale };

  return choices[shape];
}

const statusMode = ["general", "valid null fallback", "valid nested override"] as const;

type StatusFields = {
  readonly machine: string;
  readonly suffix: string;
  readonly form: (typeof labelForms)[number];
  readonly self: (typeof nodeForms)[number];
  readonly primary: (typeof shapes)[number];
  readonly nested: (typeof shapes)[number];
  readonly inner: (typeof shapes)[number];
};

function statusCase(tc: TestCase) {
  const machine = tc.draw(fromRegex("[a-z][a-z0-9-]{0,31}"));
  const suffix = tc.draw(fromRegex(String.raw`[a-z][a-z0-9-]{0,8}\.ts\.net`));
  const mode = tc.draw(sampledFrom(["general", "general", "general", ...statusMode] as const));
  const drawn = {
    form: tc.draw(sampledFrom(labelForms)),
    self: tc.draw(sampledFrom(nodeForms)),
    primary: tc.draw(sampledFrom(shapes)),
    nested: tc.draw(sampledFrom(shapes)),
    inner: tc.draw(sampledFrom(shapes)),
  };
  const valid = { form: "lowercase", self: "valid", inner: "present" } as const;
  const cases: Record<(typeof statusMode)[number], typeof drawn> = {
    general: drawn,
    "valid null fallback": { ...valid, primary: "present", nested: "null" },
    "valid nested override": { ...valid, primary: "stale", nested: "present" },
  };
  const doc = statusDocument({ machine, suffix, ...cases[mode] });
  tc.note(JSON.stringify(doc));

  return { doc, machine, mode };
}

function statusDocument(fields: StatusFields) {
  const { machine, suffix, form, self, primary, nested, inner } = fields;
  const label = {
    lowercase: machine,
    uppercase: machine.toUpperCase(),
    long: machine.padEnd(64, "z"),
    "trailing dot": `${machine}.`,
  }[form];
  type NodeEdit = {
    ID?: string | null | undefined;
    TailscaleIPs?: Array<string> | null | undefined;
  };
  const nodeEdits: Record<(typeof nodeForms)[number], NodeEdit> = {
    valid: {},
    "missing ID": { ID: undefined },
    "null ID": { ID: null },
    "empty ID": { ID: "" },
    "missing addresses": { TailscaleIPs: undefined },
    "null addresses": { TailscaleIPs: null },
    "empty addresses": { TailscaleIPs: [] },
    "mixed addresses": { TailscaleIPs: ["100.64.0.1", "invalid"] },
  };
  const node = {
    DNSName: `${label}.${suffix}.`,
    ID: "nSelf",
    TailscaleIPs: ["100.64.0.1"],
    ...nodeEdits[self],
  };

  return {
    BackendState: "Running",
    MagicDNSSuffix: projected(primary, `.${suffix}.`, "", "stale.ts.net"),
    CurrentTailnet: projected(
      nested,
      { MagicDNSSuffix: projected(inner, suffix, "", "stale.ts.net") },
      {},
      { MagicDNSSuffix: "stale.ts.net" },
    ),
    Self: node,
  };
}

async function agreedName(input: {
  readonly doc: ReturnType<typeof statusDocument>;
  readonly machine: string;
}): Promise<string | undefined> {
  const root = await mkdtempSocket("pt-");
  const fixture = { root, agent: join(root, "agent"), tailscale: join(root, "tailscale") };
  vi.stubEnv("HOME", root);
  try {
    await writeFile(
      fixture.tailscale,
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(input.doc)}'\n`,
      { mode: 0o700 },
    );
    const [parsed, native] = await Promise.all([
      tailscaleSelf(fixture.tailscale).then(
        ({ name }) => name,
        () => undefined,
      ),
      nativeDiagnosis(fixture, input.machine),
    ]);
    expectDiagnosticField(native, "remote.self.name", parsed);
    expectDiagnosticField(native, "remote.reason", expectedDiagnosis(parsed, input.machine));

    return parsed;
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

function assertKnownValid(
  mode: (typeof statusMode)[number],
  parsed: string | undefined,
  machine: string,
): void {
  if (mode !== "general") {
    assert.equal(parsed, machine);
  }
}

function expectedDiagnosis(label: string | undefined, machine: string): string | undefined {
  if (label === undefined) {
    return "tailscale-error";
  }

  return label === machine ? undefined : "own-name";
}

const validStatus: StatusFields = {
  machine: "desk",
  suffix: "tail.ts.net",
  form: "lowercase",
  self: "valid",
  primary: "present",
  nested: "present",
  inner: "present",
};

const usableSuffixes = new Set([
  "present/missing/present",
  "present/null/present",
  "present/empty/present",
  "present/present/missing",
  "present/present/empty",
  "present/present/present",
  "missing/present/present",
  "empty/present/present",
  "stale/present/present",
]);

const suffixCases = shapes.flatMap((primary) =>
  shapes.flatMap((nested) =>
    (nested === "present" ? shapes : (["present"] as const)).map((inner) => {
      const name = `${primary}/${nested}/${inner}`;

      return {
        name: `suffix ${name}`,
        fields: { ...validStatus, primary, nested, inner },
        expected: usableSuffixes.has(name) ? "desk" : undefined,
      };
    }),
  ),
);
const nodeCases = nodeForms.map((self) => ({
  name: `node ${self}`,
  fields: { ...validStatus, self },
  expected: self === "valid" ? "desk" : undefined,
}));
const formNames: Record<(typeof labelForms)[number], string | undefined> = {
  lowercase: "desk",
  uppercase: "DESK",
  long: "desk".padEnd(64, "z"),
  "trailing dot": undefined,
};
const formCases = labelForms.map((form) => ({
  name: `label ${form}`,
  fields: { ...validStatus, form },
  expected: formNames[form],
}));

const statusSettings = nativePropertySettings(12);

describe("Tailscale status parser agreement", () => {
  test.each([...suffixCases, ...nodeCases, ...formCases])(
    "Setup and native diagnose read the same name: $name",
    async ({ fields, expected }) => {
      const doc = statusDocument(fields);

      await expect(agreedName({ doc, machine: fields.machine })).resolves.toBe(expected);
    },
  );

  test(
    "Setup and native diagnose agree on the label parsed from a Tailscale status document",
    { timeout: propertyTimeout(75_000, 100) },
    async () => {
      await reachRun(statusSettings, statusMode, async (tc, hit) => {
        const input = statusCase(tc);
        assertKnownValid(input.mode, await agreedName(input), input.machine);
        hit(input.mode);
      });
    },
  );
});
