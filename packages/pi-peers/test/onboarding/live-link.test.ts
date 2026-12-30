import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, expect, test, vi } from "vitest";
import { digest } from "../../onboarding/files.js";
import { storedOutcome } from "../../onboarding/menu/progress.js";
import type { Restart } from "../../onboarding/route.js";
import { parseJson } from "../../onboarding/schema.js";
import {
  offline,
  hostFor,
  accept,
  attach,
  edit,
  answer,
  required,
  admission,
  settingsBytes,
  recordAt,
  expectAdmission,
} from "./live-support.js";
import type { Host, Socket, Seed } from "./live-support.js";
import { gatewayStub, sandbox, seedManaged, tailscaleStub, wirePeer } from "./support.js";

describe("live gateway workflows", () => {
  type LinkContext = {
    opening: ReturnType<typeof edit>;
    host: Host;
    tailscale: Awaited<ReturnType<typeof tailscaleStub>>;
    seed: Seed;
    before: Awaited<ReturnType<typeof settingsBytes>>;
    restart: ReturnType<typeof vi.fn<Restart>>;
    socket: Socket;
    original: Awaited<ReturnType<typeof attach>>;
    notices: ReadonlyArray<string>;
    calls: ReadonlyArray<ReadonlyArray<string>>;
  };

  async function linkBlocked({
    opening,
    host,
    tailscale,
    seed,
    before,
    restart,
    socket,
    notices,
    calls,
  }: LinkContext) {
    await opening.done;
    const notice = host.notifications.items.at(-1)?.message;
    for (const expected of notices) {
      assert(notice?.includes(expected) === true);
    }
    expect(tailscale.calls()).toStrictEqual(calls);
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
    expect(restart).not.toHaveBeenCalled();
    expect(socket.frames).toHaveLength(1);
  }

  async function linkEstablished({
    opening,
    host,
    tailscale,
    seed,
    before,
    restart,
    socket,
    original,
    calls,
  }: LinkContext) {
    const linked = await admission(socket, 1, opening.done);
    expect(linked.frame.expectedConfigSha256).toBe(digest(await readFile(seed.paths.gateway)));
    expect(parseJson(await readFile(seed.paths.gateway, "utf8"))).toMatchObject({
      machineId: "desk",
      remote: {
        endpoint: { mode: "connect", address: "100.64.0.2:7443" },
        tailscale: tailscale.executable,
      },
      policies: seed.plan.gateway.policies,
    });
    expect(linked.frame.runtimeNonce).not.toBe(original.peer.runtimeNonce);
    accept(linked, "desk");
    await opening.done;
    const result = storedOutcome(host.reports.items.at(-1)?.data);
    expect(result).toMatchObject({
      ok: true,
      headline: expect.stringContaining("✓ Linked over Tailscale") as unknown,
      next: expect.stringContaining(
        "Then link the other computer the same way and choose Doctor",
      ) as unknown,
      notice: expect.stringContaining(
        "the restart was not confirmed. No second request was sent.",
      ) as unknown,
    });
    expect(parseJson(required(required(result).grant))).toStrictEqual({
      src: ["dev-01"],
      dst: ["desk"],
      app: {
        "github.com/mich-murphy/cap/pi-peers": [{ scopes: ["local"], allow: ["discover", "push"] }],
      },
    });
    expect(tailscale.calls()).toStrictEqual(calls);
    expect(restart).toHaveBeenCalledTimes(1);
    const removal = edit(host, ["Remove the remote link"]);
    await removal.choose;
    const consent = await removal.next();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(host.consents.items).toStrictEqual(["Link"]);
    consent.answer("Remove link: Ready");
    const unlinked = await expectAdmission(socket, 2, removal.done, {
      hash: seed.setup.gatewaySha256,
      scopes: ["local"],
    });
    expect(unlinked.frame.runtimeNonce).not.toBe(linked.frame.runtimeNonce);
    expect(unlinked.frame.sessionId).toBe(original.peer.sessionId);
    accept(unlinked, "desk");
    await removal.done;
    expect(storedOutcome(host.reports.items.at(-1)?.data)).toMatchObject({
      ok: true,
      headline: "✓ Remote link removed",
    });
    await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
    expect(restart).toHaveBeenCalledTimes(2);
    expect(host.consents.items).toStrictEqual(["Link", "Remove"]);
    expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "register",
      "register",
    ]);
  }

  const selfCommand = ["status", "--json", "--peers=false"];

  const ipCommand = ["ip", "-1", "dev-01"];

  test.each([
    {
      kind: "laptop drift",
      selfName: "laptop",
      ip: "100.64.0.2",
      notices: [
        "this computer's tailnet name is laptop but its machine name is desk",
        "Change Machine to laptop",
      ],
      calls: [selfCommand],
      verify: linkBlocked,
    },
    {
      kind: "self address",
      selfName: "desk",
      ip: "100.64.0.1",
      notices: ["that address is this computer"],
      calls: [selfCommand, ipCommand],
      verify: linkBlocked,
    },
    {
      kind: "link and remove",
      selfName: "desk",
      ip: "100.64.0.2",
      notices: [],
      calls: [selfCommand, ipCommand, ["whois", "--json", "100.64.0.2"]],
      verify: linkEstablished,
    },
  ])(
    "Link checks the tailnet only after consent and handles $kind",
    async ({ selfName, ip, notices, calls, verify }) => {
      const box = await sandbox();
      const stub = await gatewayStub(box);
      const tailscale = await tailscaleStub(box, {
        self: {
          stdout: JSON.stringify({
            BackendState: "Running",
            MagicDNSSuffix: "tail.ts.net",
            Self: {
              ID: "nSelf",
              DNSName: `${selfName}.tail.ts.net.`,
              TailscaleIPs: ["100.64.0.1"],
            },
          }),
        },
        ip: { stdout: `${ip}\n` },
        whois: {
          stdout: JSON.stringify({
            Node: { Name: "dev-01.tail.ts.net.", Addresses: ["100.64.0.2/32"] },
          }),
        },
      });
      const seed = await seedManaged(box, stub.executable);
      const socket = await wirePeer(box, seed.paths.socket);
      const restart = vi.fn<Restart>(async (reviewed) => {
        expect(reviewed).toStrictEqual(await recordAt(seed.paths));
        expect(reviewed.gatewayPath).toBe(seed.paths.gateway);
        return "uncertain";
      });
      const host = hostFor(box, {
        setup: {
          backend: { acquire: offline },
          description: "Sandbox",
          tailscale: tailscale.executable,
          restart,
        },
      });
      const original = await attach(host, socket, 0, seed);
      const before = await settingsBytes(seed.paths);
      const opening = edit(host, [
        "Link a remote computer",
        "Connection: Listen on this computer",
        "Other computer: Required",
        "dev-01",
        "Review details",
      ]);
      await opening.choose;
      const review = await opening.next();
      expect(review.title).toContain("dev-01");
      expect(tailscale.calls()).toStrictEqual([]);
      await expect(settingsBytes(seed.paths)).resolves.toStrictEqual(before);
      expect(restart).not.toHaveBeenCalled();
      review.answer("Back");
      await answer(opening.menu.dialog(6), "Link: Ready");
      await verify({
        opening,
        host,
        tailscale,
        seed,
        before,
        restart,
        socket,
        original,
        notices,
        calls,
      });
    },
  );
});
