import { describe, expect, test } from "vitest";
import { resolveHost, tailscaleSelf, whoisName } from "../../onboarding/tailscale.js";
import { sandbox, tailscaleStub } from "./support.js";

const unexpected = "Tailscale failed or gave an unexpected answer";
const offline = "Tailscale is not running or not logged in";

function json(value: unknown) {
  return { stdout: JSON.stringify(value) };
}

describe("Tailscale lookups", () => {
  test("self status preserves the MagicDNS label and addresses and classifies bad status", async () => {
    const box = await sandbox();
    const addresses = ["100.64.0.1", "fd7a:115c:a1e0::1"];
    const running = {
      BackendState: "Running",
      MagicDNSSuffix: "tail0000.ts.net",
      Self: { ID: "self", DNSName: "laptop.tail0000.ts.net.", TailscaleIPs: addresses },
    };
    const stub = await tailscaleStub(box, { self: json(running) });
    await expect(tailscaleSelf(stub.executable)).resolves.toStrictEqual({
      name: "laptop",
      addresses,
    });
    await stub.configure({ self: json({ BackendState: "NeedsLogin" }) });
    await expect(tailscaleSelf(stub.executable)).rejects.toThrow(offline);
    await stub.configure({ self: json({ BackendState: "Stopped" }) });
    await expect(tailscaleSelf(stub.executable)).rejects.toThrow(offline);
    await stub.configure({ self: { stdout: "not JSON" } });
    await expect(tailscaleSelf(stub.executable)).rejects.toThrow(unexpected);
    await stub.configure({
      self: json({ ...running, Self: { ...running.Self, TailscaleIPs: [] } }),
    });
    await expect(tailscaleSelf(stub.executable)).rejects.toThrow(unexpected);
    expect(stub.calls()).toStrictEqual(
      Array.from({ length: 5 }, () => ["status", "--json", "--peers=false"]),
    );
  });

  test("numeric endpoints skip lookup and MagicDNS full names are queried with a trailing dot", async () => {
    const box = await sandbox();
    const stub = await tailscaleStub(box);
    await expect(resolveHost(stub.executable, "100.64.0.2")).resolves.toBe("100.64.0.2");
    await expect(resolveHost(stub.executable, "fd7a:115c:a1e0::2")).resolves.toBe(
      "fd7a:115c:a1e0::2",
    );
    expect(stub.calls()).toStrictEqual([]);
    await expect(resolveHost(stub.executable, "dev-01")).resolves.toBe("100.64.0.2");
    await expect(resolveHost(stub.executable, "dev-01.tail0000.ts.net")).resolves.toBe(
      "100.64.0.2",
    );
    await expect(resolveHost(stub.executable, "dev-01.tail0000.ts.net.")).resolves.toBe(
      "100.64.0.2",
    );
    await stub.configure({ ip: { exitCode: 1 } });
    await expect(resolveHost(stub.executable, "nowhere")).rejects.toThrow(
      "no tailnet computer is called nowhere",
    );
    expect(stub.calls()).toStrictEqual([
      ["ip", "-1", "dev-01"],
      ["ip", "-1", "dev-01.tail0000.ts.net."],
      ["ip", "-1", "dev-01.tail0000.ts.net."],
      ["ip", "-1", "nowhere"],
    ]);
  });

  test("whois names only matching addresses and distinguishes offline from unknown computers", async () => {
    const box = await sandbox();
    const stub = await tailscaleStub(box, {
      whois: json({
        Node: { Name: "BUILD-BOX.tail0000.ts.net.", Addresses: ["100.64.0.2/32", "100.64.0.3/32"] },
      }),
    });
    await expect(whoisName(stub.executable, "100.64.0.3")).resolves.toBe("build-box");
    await expect(whoisName(stub.executable, "100.64.0.9")).rejects.toThrow(unexpected);
    await stub.configure({ whois: { exitCode: 1, stderr: "no match" } });
    await expect(whoisName(stub.executable, "100.64.0.9")).rejects.toThrow(
      "no tailnet computer has the address 100.64.0.9",
    );
    await stub.configure({ whois: { exitCode: 1, stderr: "Tailscale is not running" } });
    await expect(whoisName(stub.executable, "100.64.0.9")).rejects.toThrow(offline);
    expect(stub.calls()).toStrictEqual([
      ["whois", "--json", "100.64.0.3"],
      ["whois", "--json", "100.64.0.9"],
      ["whois", "--json", "100.64.0.9"],
      ["whois", "--json", "100.64.0.9"],
    ]);
  });
});
