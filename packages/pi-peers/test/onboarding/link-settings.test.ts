import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom, booleans, text } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../../test-support/hegel-settings.js";
import { outcomeLines, storedOutcome } from "../../onboarding/menu/progress.js";
import { remoteDraft, remoteGate } from "../../onboarding/menu/remote-form.js";
import { currentPlan, defaultChoices, localPlan } from "../../onboarding/plan.js";
import {
  grantInto,
  joinAddress,
  linkedPlan,
  savedLink,
  savedTailscale,
  unlinkedPlan,
} from "../../onboarding/remote.js";
import { decodeGateway, parseJson } from "../../onboarding/schema.js";
import { sandbox } from "./support.js";

const permissionSets = [[], ["discover"], ["push"], ["discover", "push"]] as const;

function roundTrip(tc: TestCase, socketPath: string): void {
  const serial = tc.draw(integers({ minValue: 2, maxValue: 254 }));
  const mode = tc.draw(sampledFrom(["connect", "listen"] as const));
  const ipv6 = tc.draw(booleans());
  const port = tc.draw(integers({ minValue: 1, maxValue: 65_535 }));
  const permissions = tc.draw(sampledFrom(permissionSets));
  const oldPolicies = tc.draw(booleans());
  const tailscale = tc.draw(booleans()) ? "/opt/tailscale" : undefined;
  const machineId = `desk-${String(serial)}`;
  const scopeId = `Scope_${String(serial)}`;
  const ip = ipv6 ? `fd7a:115c:a1e0::${serial.toString(16)}` : `100.64.0.${String(serial)}`;
  const endpoint = { mode, address: ipv6 ? `[${ip}]:${String(port)}` : `${ip}:${String(port)}` };
  const choices = { machineId, scopeId, label: `Desk ${String(serial)}`, permissions };
  const policies = permissions.length === 0 ? [] : [{ machineId, scopeId, permissions }];
  const gateway = { machineId, socketPath, scopeIds: [scopeId], policies };
  const adapter = { ...gateway, label: choices.label };
  const legacy = { machineId: "other", scopeId, permissions: ["discover"] as const };
  const plan = oldPolicies
    ? {
        choices,
        adapter: { ...adapter, policies: [...policies, legacy] },
        gateway: {
          ...gateway,
          policies: [
            ...policies.map((policy) => ({ ...policy, direction: "outgoing" as const })),
            { ...legacy, direction: "incoming" as const },
            { ...legacy, direction: "outgoing" as const },
          ],
        },
      }
    : { choices, adapter, gateway };
  const linked = linkedPlan(plan, { mode, address: joinAddress(ip, port) }, tailscale);
  const remote = tailscale === undefined ? { endpoint } : { endpoint, tailscale };
  expect(linked).toStrictEqual({ choices, adapter, gateway: { ...gateway, remote } });
  expect(unlinkedPlan(plan)).toStrictEqual({ choices, adapter, gateway });
  const reopened = currentPlan(linked.adapter, Buffer.from(JSON.stringify(linked.gateway)));
  expect(savedLink(reopened)).toStrictEqual({ endpoint, retired: false });
  expect(savedTailscale(reopened)).toBe(tailscale);
  expect(remoteDraft(savedLink(reopened)?.endpoint)).toStrictEqual({
    mode,
    host: mode === "connect" ? ip : "",
    port: String(port),
  });
  expect(unlinkedPlan(reopened)).toStrictEqual({ choices, adapter, gateway });
}

function expectedGate(kind: string, mode: string, host: string, port: string) {
  if (kind === "ready") {
    return { kind, value: { mode, host, port: Number(port) } };
  }

  return kind === "missing" ? { kind, reason: "Other computer" } : { kind };
}

const first = { mode: "connect", address: "100.64.0.2:7443" } as const;
const replacement = { mode: "connect", address: "100.64.0.3:7443" } as const;

function expectedNewRemote(tailscale: string | undefined) {
  return tailscale === undefined ? { endpoint: first } : { endpoint: first, tailscale };
}

function grantRoundTrip(tc: TestCase): void {
  const machine = `m${tc.draw(text({ alphabet: "abcdefghijklmnopqrstuvwxyz0123456789-", maxSize: 31 }))}`;
  const scope = tc.draw(
    text({
      alphabet: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-",
      minSize: 1,
      maxSize: 64,
    }),
  );
  const listen = tc.draw(booleans());
  const other = listen && tc.draw(booleans()) ? "<other computer>" : "other";
  const port = tc.draw(integers({ minValue: 1, maxValue: 65_535 }));
  const grant = JSON.stringify(grantInto(machine, other, scope, listen ? port : undefined));
  const saved = { ok: true, headline: "Linked over Tailscale", facts: [], grant };
  const restored = storedOutcome(parseJson(JSON.stringify(saved)));
  const expected = {
    src: [other],
    dst: [machine],
    app: {
      "github.com/mich-murphy/cap/pi-peers": [{ scopes: [scope], allow: ["discover", "push"] }],
    },
    ...(listen ? { ip: [`tcp:${String(port)}`] } : null),
  };
  expect(restored).toStrictEqual(saved);
  expect(
    outcomeLines(restored ?? saved).map((line) =>
      line === saved.headline ? line : parseJson(line),
    ),
  ).toStrictEqual([saved.headline, expected]);
}

describe("saved link settings", () => {
  test("copyable grants preserve valid machine names, scopes and listener ports through storage", async () => {
    await sandbox();
    assertHegel(propertySettings(64), grantRoundTrip);
  });

  test("saved IPv4 and IPv6 links round-trip through the form and unlink back to same-machine grants", async () => {
    const box = await sandbox();
    const socketPath = join(box.root, "s");
    assertHegel(propertySettings(64), (tc) => {
      roundTrip(tc, socketPath);
    });
  });

  test.each([
    ["minimum port", "listen", "", "1", "ready"],
    ["default port", "listen", "", "7443", "ready"],
    ["maximum port", "connect", "dev-01", "65535", "ready"],
    ["zero port", "listen", "", "0", "invalid"],
    ["overflow port", "connect", "dev-01", "65536", "invalid"],
    ["fractional port", "connect", "dev-01", "1.5", "invalid"],
    ["nameless connector", "connect", "", "7443", "missing"],
    [
      "253-character name",
      "connect",
      `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`,
      "7443",
      "ready",
    ],
    [
      "254-character name",
      "connect",
      `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(62)}`,
      "7443",
      "invalid",
    ],
    ["64-character label", "connect", `${"a".repeat(64)}.tail.ts.net`, "7443", "invalid"],
    ["invalid label character", "connect", "dev_01.tail.ts.net", "7443", "invalid"],
  ] as const)(
    "the guided form checks %s before any link work",
    async (_name, mode, host, port, kind) => {
      await sandbox();
      const gate = remoteGate({ mode, host, port });
      expect(gate).toMatchObject(expectedGate(kind, mode, host, port));
    },
  );

  test.each([undefined, "/opt/tailscale"])(
    "a new link with path %s omits both optional gateway timers",
    async (tailscale) => {
      const box = await sandbox();
      const plan = localPlan(defaultChoices("laptop"), join(box.root, "s"));
      const remote = expectedNewRemote(tailscale);
      const linked = linkedPlan(plan, first, tailscale);
      expect(linked.gateway).toStrictEqual({ ...plan.gateway, remote });
      expect(plan.gateway.policies).toStrictEqual([
        { machineId: "laptop", scopeId: "local", permissions: ["discover", "push"] },
      ]);
    },
  );

  test.each([
    [60, 250],
    [120, 300],
    [86_400, 3_600_000],
  ])(
    "relinking preserves saved timers %i s and %i ms",
    async (replyWindowSeconds, refreshMilliseconds) => {
      const box = await sandbox();
      const plan = localPlan(defaultChoices("laptop"), join(box.root, "s"));
      const timers = { replyWindowSeconds, refreshMilliseconds };
      const gateway = {
        ...plan.gateway,
        remote: { endpoint: first, tailscale: "/opt/tailscale", ...timers },
      };
      const saved = currentPlan(plan.adapter, Buffer.from(JSON.stringify(gateway)));
      expect(saved.gateway).toStrictEqual(gateway);
      expect(linkedPlan(saved, replacement, "/opt/tailscale").gateway.remote).toStrictEqual({
        endpoint: replacement,
        tailscale: "/opt/tailscale",
        ...timers,
      });
    },
  );

  test.each([
    ["replyWindowSeconds", null],
    ["replyWindowSeconds", 59],
    ["replyWindowSeconds", 60.5],
    ["replyWindowSeconds", 86_401],
    ["replyWindowSeconds", "120"],
    ["refreshMilliseconds", null],
    ["refreshMilliseconds", 249],
    ["refreshMilliseconds", 250.5],
    ["refreshMilliseconds", 3_600_001],
    ["refreshMilliseconds", "300"],
  ] as const)("gateway settings reject %s set to %j", async (field, value) => {
    const box = await sandbox();
    const { gateway } = localPlan(defaultChoices("laptop"), join(box.root, "s"));
    expect(() =>
      decodeGateway({ ...gateway, remote: { endpoint: first, [field]: value } }),
    ).toThrow(field);
  });

  test("an incomplete retired record cannot masquerade as a Tailscale listener", async () => {
    const box = await sandbox();
    const { gateway } = localPlan(defaultChoices("laptop"), join(box.root, "s"));
    expect(() =>
      decodeGateway(
        parseJson(
          JSON.stringify({
            ...gateway,
            remote: { endpoint: { mode: "listen", address: "100.64.0.1:7443" }, crls: ["/c.crl"] },
          }),
        ),
      ),
    ).toThrow("crls");
  });
});
