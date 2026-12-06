import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import type { Permission } from "../adapter/config.js";
import { remoteDraft, remoteGate } from "../onboarding/menu/remote-form.js";
import { defaultChoices, localPlan } from "../onboarding/plan.js";
import type { LocalPlan } from "../onboarding/plan.js";
import { joinAddress, linkedPlan, unlinkedPlan } from "../onboarding/remote.js";
import { decodeGateway, parseJson } from "../onboarding/schema.js";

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
