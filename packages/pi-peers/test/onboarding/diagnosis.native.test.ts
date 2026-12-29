import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { managedSnapshot } from "../../onboarding/managed.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import { tailscaleSelf } from "../../onboarding/tailscale.js";
import { sandbox, seedManaged, tailscaleStub } from "./support.js";
import { gatewayBinary, output, trackChildren } from "./support.native.js";

const nested = (MagicDNSSuffix: string | null) => ({ MagicDNSSuffix });

function reasonFor(name: string | undefined) {
  if (name === undefined) {
    return "tailscale-error";
  }
  return name === "desk" ? undefined : "own-name";
}

describe("Native diagnosis", () => {
  test(
    "The native diagnosis and Setup agree on MagicDNS suffix fallback and self identity",
    { timeout: 60_000 },
    async () => {
      const box = await sandbox();
      const tailscale = await tailscaleStub(box);
      const { setup, plan } = await seedManaged(box, gatewayBinary);
      await writeFile(
        setup.gatewayPath,
        JSON.stringify({
          ...plan.gateway,
          remote: {
            tailscale: tailscale.executable,
            endpoint: { mode: "listen", address: "100.64.0.1:7443" },
          },
        }),
      );
      const self = { ID: "nSelf", DNSName: "desk.tail.ts.net.", TailscaleIPs: ["100.64.0.1"] };

      const valid = ".tail.ts.net.";
      const stale = "stale.ts.net";
      const names: Array<{
        root?: string | null;
        tailnet?: object | null;
        dns?: string;
        expected?: string;
      }> = [
        { root: valid, expected: "desk" },
        { root: valid, tailnet: null, expected: "desk" },
        { root: valid, tailnet: {}, expected: "desk" },
        { root: valid, tailnet: nested(""), expected: "desk" },
        { root: stale, tailnet: nested("tail.ts.net"), expected: "desk" },
        { root: "", tailnet: nested("tail.ts.net"), expected: "desk" },
        { tailnet: nested("tail.ts.net"), expected: "desk" },
        { root: valid, tailnet: nested(stale) },
        { root: valid, tailnet: nested(null) },
        { root: null, tailnet: nested("tail.ts.net") },
        { root: stale },
        { root: "", tailnet: null },
        {},
        { root: valid, dns: "desk..tail.ts.net." },
        { root: valid, dns: ".tail.ts.net." },
        { root: valid, dns: "desk.tail.ts.net" },
        { root: valid, dns: "DESK.tail.ts.net.", expected: "DESK" },
        {
          root: valid,
          dns: `desk${"z".repeat(60)}.tail.ts.net.`,
          expected: `desk${"z".repeat(60)}`,
        },
      ];
      const cases = [
        ...names.map(({ root, tailnet, dns, expected }) => ({
          status: {
            MagicDNSSuffix: root,
            CurrentTailnet: tailnet,
            Self: { ...self, DNSName: [dns, self.DNSName].find((value) => value !== undefined) },
          },
          expected,
        })),
        ...[
          { ID: undefined },
          { ID: null },
          { ID: "" },
          { TailscaleIPs: undefined },
          { TailscaleIPs: null },
          { TailscaleIPs: [] },
          { TailscaleIPs: ["100.64.0.1", "invalid"] },
        ].map((invalid) => ({
          status: { MagicDNSSuffix: valid, Self: { ...self, ...invalid } },
          expected: undefined,
        })),
      ];
      const check = async ({ status, expected }: (typeof cases)[number]) => {
        const stdout = JSON.stringify({ BackendState: "Running", ...status });
        await tailscale.configure({ self: { stdout } });
        const [native, js] = await Promise.all([
          managedSnapshot(setup),
          tailscaleSelf(tailscale.executable).then(
            ({ name }) => name,
            () => undefined,
          ),
        ]);
        expect({ stdout, js, native: native.self, reason: native.reason }).toStrictEqual({
          stdout,
          js: expected,
          native: expected,
          reason: reasonFor(expected),
        });
      };
      let completed = Promise.resolve();
      for (const row of cases) {
        completed = completed.then(async () => check(row));
      }
      await completed;
    },
  );
  test("Setup and the native CLI require a socket filename", { timeout: 60_000 }, async () => {
    const box = await sandbox();
    const children = trackChildren(box);
    const choices = defaultChoices("desk");
    const accepted = `${box.root}/é${"x".repeat(97 - Buffer.byteLength(box.root))}`;
    expect(Buffer.byteLength(accepted)).toBe(100);
    const plan = localPlan(choices, accepted);
    expect(plan.adapter.socketPath).toBe(accepted);
    expect(() => localPlan(choices, `${accepted}x`)).toThrow("longer than 100 bytes");
    const config = join(box.root, "gateway.json");
    const diagnose = async (socketPath: string) => {
      await writeFile(config, JSON.stringify({ ...plan.gateway, socketPath }), { mode: 0o600 });
      return output(
        children.spawn(gatewayBinary, ["--diagnose", config], {
          stdio: ["ignore", "pipe", "pipe"],
        }),
      );
    };
    await expect(diagnose(accepted)).resolves.toContain('"state":"disabled"');
    await expect(lstat(accepted)).rejects.toMatchObject({ code: "ENOENT" });
    let complete = Promise.resolve();
    for (const invalid of [
      "/",
      "relative.sock",
      "/home/alice/run/",
      "/private/tmp/folder/",
      "/private/tmp/folder/.",
      "/private/tmp/folder/..",
      "/run/",
      "/run/.",
      "/run/..",
    ]) {
      complete = complete.then(async () => {
        expect(() => localPlan(choices, invalid)).toThrow(/socketPath/u);
        return expect(diagnose(invalid)).rejects.toThrow(
          "pi-gateway: invalid gateway configuration",
        );
      });
    }
    await complete;
  });
});
