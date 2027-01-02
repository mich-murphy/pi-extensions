import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createAdapterRuntime } from "../../adapter/runtime.js";
import { setupPaths } from "../../onboarding/backend.js";
import { outcomeLines, storedOutcome } from "../../onboarding/menu/progress.js";
import { defaultChoices, localPlan } from "../../onboarding/plan.js";
import type { LocalPlan } from "../../onboarding/plan.js";
import { decodeManaged, parseJson } from "../../onboarding/schema.js";
import {
  extensionHost,
  gatewayStub,
  terminalMenu,
  sandbox,
  seedManaged,
  tailscaleStub,
  wirePeer,
} from "./support.js";
import type { MenuScreen } from "./terminal-menu.js";

const status = ["status", "--json", "--peers=false"];
const whois = (ip: string) => ["whois", "--json", ip];
const lookup = (name: string) => ["ip", "-1", name];
const next =
  "Then link the other computer the same way and choose Doctor (see docs/remote-setup.md).";
const policy = "github.com/mich-murphy/cap/pi-peers";
const json = (value: unknown) => ({ stdout: JSON.stringify(value) });

function self(name: string, ips: ReadonlyArray<string> = ["100.64.0.1"]) {
  return json({
    BackendState: "Running",
    MagicDNSSuffix: "tail0000.ts.net",
    Self: { ID: "self", DNSName: `${name}.tail0000.ts.net.`, TailscaleIPs: ips },
  });
}

function peer(name: string, ip: string) {
  return json({ Node: { Name: `${name}.tail0000.ts.net.`, Addresses: [`${ip}/32`] } });
}

type Wire = Awaited<ReturnType<typeof wirePeer>>;
type Setup = NonNullable<NonNullable<Parameters<typeof extensionHost>[1]>["setup"]>;
type FixtureOptions = {
  machine?: string;
  scope?: string;
  plan?: (local: LocalPlan, oldKey: string) => LocalPlan;
  tailscale?: Parameters<typeof tailscaleStub>[1];
  gateway?: Parameters<typeof gatewayStub>[1];
  restart?: Setup["restart"];
  pairing?: string;
  savedCommand?: true;
};

async function fixture(options: FixtureOptions = {}) {
  const box = await sandbox();
  const machine = options.machine ?? "desk";
  const scope = options.scope ?? "local";
  const gateway = await gatewayStub(box, options.gateway);
  const tailscale = await tailscaleStub(box, { self: self(machine), ...options.tailscale });
  const socketPath = join(box.root, "s");
  const local = localPlan({ ...defaultChoices(machine), scopeId: scope }, socketPath);
  const oldKey = join(setupPaths(box.agentDir).directory, "pair-old", "secret.key");
  const initial = options.plan?.(local, oldKey) ?? local;
  const plan =
    options.savedCommand === true
      ? {
          ...initial,
          gateway: {
            ...initial.gateway,
            remote: {
              endpoint: { mode: "listen" as const, address: "100.64.0.1:7443" },
              tailscale: tailscale.executable,
            },
          },
        }
      : initial;
  const seed = await seedManaged(box, gateway.executable, {
    plan,
    ...(options.pairing === undefined ? null : { pairing: options.pairing }),
  });
  const socketReady = Promise.withResolvers<Wire>();
  let socket: Wire | undefined;
  const openSocket = async () => {
    socket ??= await wirePeer(box, socketPath);
    socketReady.resolve(socket);

    return socket;
  };
  const runtime = vi.fn<typeof createAdapterRuntime>(async (...args) => {
    await openSocket();

    return createAdapterRuntime(...args);
  });
  const acquire = vi.fn<Setup["backend"]["acquire"]>(async () => {
    throw new Error("Link must not acquire another gateway");
  });
  const host = extensionHost(box, {
    setup: {
      description: "offline gateway",
      backend: { acquire },
      ...(options.savedCommand === true ? null : { tailscale: tailscale.executable }),
      ...(options.restart === undefined ? null : { restart: options.restart }),
      runtime,
    },
  });
  const saved = async () => ({
    adapter: parseJson(await readFile(seed.paths.adapter)),
    gateway: parseJson(await readFile(seed.paths.gateway)),
  });
  const snapshot = async () => {
    const entries = await readdir(seed.paths.directory, { withFileTypes: true });
    const names = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .toSorted();
    const files = await Promise.all(
      names.map(async (name) => readFile(join(seed.paths.directory, name))),
    );

    return {
      names: entries.map((entry) => entry.name).toSorted(),
      files,
      adapter: await readFile(seed.paths.adapter),
    };
  };

  return {
    ...seed,
    box,
    host,
    local,
    oldKey,
    tailscale,
    gateway,
    acquire,
    runtime,
    openSocket,
    socketReady: socketReady.promise,
    saved,
    snapshot,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function setupMenu(f: Fixture) {
  const menu = terminalMenu(f.box.signal);
  const done = f.host.command("setup", menu);
  let index = 0;
  const dialog = async () =>
    Promise.race([
      menu.screen(index++),
      done.then(() => {
        throw new Error("Setup closed before showing the expected dialog");
      }),
    ]);
  const choose = async (label: string | undefined) => {
    const shown = await dialog();
    shown.answer(label);
  };

  return { done, dialog, choose, result: () => menu.screens.at(-1)?.title };
}

function selectOptions(dialog: MenuScreen) {
  return dialog.kind === "select" ? dialog.choices : [];
}

async function linkForm(
  f: Fixture,
  input: { mode: "listen" | "connect"; host?: string | undefined; port?: number | undefined },
) {
  const menu = setupMenu(f);
  const setup = await menu.dialog();
  if (selectOptions(setup).includes("Continue")) {
    setup.answer("Continue");
    await menu.choose("Link a remote computer");
  } else {
    setup.answer("Link a remote computer");
  }
  const current = await menu.dialog();
  expect(current.kind).toBe("select");
  if (current.kind !== "select") {
    throw new Error("Expected the Link form");
  }
  const connection = current.choices.find((choice) => choice.startsWith("Connection: ")) ?? "";
  const expected =
    input.mode === "listen"
      ? "Connection: Listen on this computer"
      : "Connection: Connect to another computer";
  let form = current;
  if (connection !== expected) {
    current.answer(connection);
    await menu.choose(expected.slice("Connection: ".length));
    const changed = await menu.dialog();
    if (changed.kind !== "select") {
      throw new Error("Expected the edited Link form");
    }
    form = changed;
  }
  expect(form.choices).toContain(expected);
  const enter = async (label: string, value: string) => {
    form.answer(form.choices.find((choice) => choice.startsWith(`${label}: `)) ?? "");
    await menu.choose(value);
    const edited = await menu.dialog();
    if (edited.kind !== "select") {
      throw new Error("Expected the edited Link form");
    }
    form = edited;
  };
  if (input.host !== undefined) {
    await enter("Other computer", input.host);
  }
  if (input.port !== undefined) {
    await enter("Port", String(input.port));
  }

  return { ...menu, form };
}

async function reviewedLink(f: Fixture, options: Parameters<typeof linkForm>[1]) {
  const { form, dialog, ...menu } = await linkForm(f, options);
  form.answer("Link: Ready");
  const review = await dialog();
  expect(review.title).toContain("Your tailnet policy decides what it may do here");
  review.answer("Back");

  return menu;
}

async function register(
  f: Fixture,
  wire: Wire,
  index: number,
  hash: string,
  done?: Promise<unknown>,
) {
  const registration = await (done === undefined
    ? wire.registration(index)
    : Promise.race([
        wire.registration(index),
        done.then(() => {
          throw new Error(`Link closed before registration ${String(index)}`);
        }),
      ]));
  const { frame } = registration;
  expect(frame.expectedConfigSha256).toBe(hash);
  registration.reply({
    tag: "ok",
    value: {
      peer: {
        machineId: f.config.machineId,
        sessionId: frame.sessionId,
        runtimeNonce: frame.runtimeNonce,
      },
      scopeIds: f.config.scopeIds,
    },
  });

  return registration;
}

async function savedHash(f: Fixture): Promise<string> {
  const bytes = await readFile(f.paths.metadata, "utf8");
  const data = decodeManaged(parseJson(bytes));

  return data.gatewaySha256;
}

function expectNotice(
  notice: string,
  immediate: string | undefined,
  lines: ReadonlyArray<string>,
): void {
  expect(immediate).toContain(notice);
  expect(lines.join("\n")).toContain(notice);
}

function reportContains(
  f: Fixture,
  index: number,
  immediate: string | undefined,
  headline: string,
  advice: string,
  grant: object,
  notice?: string,
): void {
  expect(immediate).toContain(headline);
  expect(immediate).toContain(advice);
  expect(immediate).toContain(next);
  const restored = storedOutcome(parseJson(JSON.stringify(f.host.reports.items[index]?.data)));
  expect(restored).toMatchObject({ ok: true, headline, next: `${advice} ${next}` });
  const shown = immediate?.split("\n").find((line) => line.startsWith("{"));
  expect(shown).toBeDefined();
  if (restored === undefined || shown === undefined) {
    throw new Error("Expected a printable grant and a restored report");
  }
  const lines = outcomeLines(restored);
  expect(lines).toContain(shown);
  expect(JSON.parse(shown) as unknown).toStrictEqual(grant);
  expect(JSON.parse(lines.find((line) => line.startsWith("{")) ?? "null") as unknown).toStrictEqual(
    grant,
  );
  if (notice !== undefined) {
    expectNotice(notice, immediate, lines);
  }
}

function expectedGrant(machine: string, other: string, scope: string, listenPort?: number) {
  return {
    src: [other],
    dst: [machine],
    app: { [policy]: [{ scopes: [scope], allow: ["discover", "push"] }] },
    ...(listenPort === undefined ? null : { ip: [`tcp:${String(listenPort)}`] }),
  };
}

const successCases = [
  {
    title: "a blank listener prefers IPv4 and prints a replacement placeholder",
    mode: "listen",
    machine: "desk",
    scope: "local",
    ips: ["fd7a:115c:a1e0::1", "100.64.0.1"],
    address: "100.64.0.1:7443",
    other: "<other computer>",
    calls: [status],
  },
  {
    title: "an IPv6-only listener brackets its IP and names the supplied computer",
    mode: "listen",
    machine: "d",
    scope: "S",
    ips: ["fd7a:115c:a1e0::1"],
    host: "dev-01",
    port: 1,
    address: "[fd7a:115c:a1e0::1]:1",
    other: "dev-01",
    calls: [status, lookup("dev-01"), whois("100.64.0.2")],
  },
  {
    title: "a listener uses whois to name a supplied IP in the grant",
    mode: "listen",
    machine: "d".repeat(32),
    scope: "Scope_0-".repeat(8),
    host: "100.64.0.3",
    port: 65_535,
    address: "100.64.0.1:65535",
    other: "build-box",
    calls: [status, whois("100.64.0.3")],
  },
  {
    title: "a named connector saves the numeric IP and custom port",
    mode: "connect",
    machine: "desk",
    scope: "local",
    host: "dev-01",
    port: 7500,
    address: "100.64.0.2:7500",
    other: "dev-01",
    calls: [status, lookup("dev-01"), whois("100.64.0.2")],
  },
  {
    title: "an IP connector saves the default port and grants no listener port",
    mode: "connect",
    machine: "desk",
    scope: "Team-1",
    host: "100.64.0.3",
    address: "100.64.0.3:7443",
    other: "build-box",
    savedCommand: true,
    calls: [status, whois("100.64.0.3")],
  },
  {
    title: "a named-IP listener uses the returned tailnet label rather than the typed address",
    mode: "listen",
    machine: "d-9",
    scope: "Scope_1",
    host: "100.64.0.2",
    address: "100.64.0.1:7443",
    other: "other",
    calls: [status, whois("100.64.0.2")],
  },
  {
    title: "a named-IP connector uses the returned tailnet label rather than the typed address",
    mode: "connect",
    machine: "d-9",
    scope: "Scope_1",
    host: "100.64.0.2",
    address: "100.64.0.2:7443",
    other: "other",
    calls: [status, whois("100.64.0.2")],
  },
] as const;

async function successfulLink(row: (typeof successCases)[number]) {
  const { mode, machine, scope, address, other, calls } = row;
  const host = "host" in row ? row.host : undefined;
  const port = "port" in row ? row.port : undefined;
  const f = await fixture({
    machine,
    scope,
    ...("savedCommand" in row ? { savedCommand: row.savedCommand } : null),
    tailscale: {
      self: self(machine, "ips" in row ? row.ips : undefined),
      whois: peer(other, host === "100.64.0.3" ? host : "100.64.0.2"),
    },
  });
  const before = await f.snapshot();
  const { choose, done, result } = await reviewedLink(f, { mode, host, port });
  await expect(f.snapshot()).resolves.toStrictEqual(before);
  expect(f.tailscale.calls()).toStrictEqual([]);
  expect(f.runtime).not.toHaveBeenCalled();
  await choose("Link: Ready");
  await choose("Link");
  const socket = await Promise.race([
    f.socketReady,
    done.then(() => {
      throw new Error("Link closed without activating");
    }),
  ]);
  await register(f, socket, 0, await savedHash(f), done);
  await done;
  expect(f.tailscale.calls()).toStrictEqual(calls);
  await expect(f.saved()).resolves.toStrictEqual({
    adapter: f.local.adapter,
    gateway: {
      ...f.local.gateway,
      remote: { endpoint: { mode, address }, tailscale: f.tailscale.executable },
    },
  });
  const where = `${mode === "listen" ? "listening on" : "connecting to"} ${address}`;
  const advice =
    other === "<other computer>"
      ? "Add the grant to your tailnet policy, replacing <other computer> with the first label of the other computer's MagicDNS name."
      : `Add the grant to your tailnet policy so ${other} may use sessions here.`;
  reportContains(
    f,
    0,
    result(),
    `✓ Linked over Tailscale — ${where}`,
    advice,
    expectedGrant(machine, other, scope, mode === "listen" ? (port ?? 7443) : undefined),
  );
  expect(f.host.reports.items).toHaveLength(1);
  expect(f.acquire).not.toHaveBeenCalled();
  await f.host.shutdown();
}

const driftAdvice = (name: string, machine: string) =>
  `this computer's tailnet name is ${name} but its machine name is ${machine}. Change Machine to ${name} in Setup, or rename this computer in Tailscale, then link again`;

describe("link setup", () => {
  test.each(successCases)("$title", successfulLink);

  test("the port field rejects zero and overflow but accepts both TCP bounds", async () => {
    const f = await fixture();
    const before = await f.snapshot();
    const menu = setupMenu(f);
    await menu.choose("Link a remote computer");
    await menu.choose("Port: 7443");
    await menu.choose("0");
    const firstError = await menu.dialog();
    expect(firstError.title).toContain("Use a port number from 1 to 65535, like 7443.");
    firstError.answer("1");
    await menu.choose("Port: 1");
    await menu.choose("65536");
    const secondError = await menu.dialog();
    expect(secondError.title).toContain("Use a port number from 1 to 65535, like 7443.");
    secondError.answer("65535");
    const ready = await menu.dialog();
    expect(selectOptions(ready)).toContain("Port: 65535");
    expect(selectOptions(ready)).toContain("Link: Ready");
    ready.answer("Back");
    await menu.choose(undefined);
    await menu.done;
    expect(f.tailscale.calls()).toStrictEqual([]);
    expect(f.host.consents.items).toStrictEqual([]);
    expect(f.host.reports.items).toStrictEqual([]);
    await expect(f.snapshot()).resolves.toStrictEqual(before);
  });

  test("upgrading a local-only gateway for Tailscale keeps it local and does not request a restart", async () => {
    const f = await fixture({
      gateway: {
        version: {
          capabilities: [
            "managed-on-demand-v1",
            "setup-lock-v1",
            "config-generation-v1",
            "gateway-control-v1",
          ],
        },
      },
    });
    const newer = await gatewayStub(f.box);
    f.acquire.mockResolvedValue(newer.executable);
    const socket = await f.openSocket();
    await f.host.start();
    await register(f, socket, 0, f.setup.gatewaySha256);
    await f.host.statuses.matching(({ text }) => text?.includes("✓") === true);
    const before = await f.saved();
    const menu = setupMenu(f);
    await menu.choose("Link a remote computer");
    const review = await menu.dialog();
    expect(review.title).toContain(
      "Linking a remote computer needs a newer gateway program that supports Tailscale.",
    );
    expect(f.tailscale.calls()).toStrictEqual([]);
    expect(f.acquire).not.toHaveBeenCalled();
    await expect(f.saved()).resolves.toStrictEqual(before);
    review.answer("Repair");
    await menu.done;
    expect(f.host.consents.items).toStrictEqual(["Repair"]);
    expect(storedOutcome(f.host.reports.items[0]?.data)).toMatchObject({
      ok: true,
      headline: "✓ Installation repaired",
    });
    expect(f.acquire).toHaveBeenCalledTimes(1);
    const metadata = decodeManaged(parseJson(await readFile(f.paths.metadata)));
    expect(metadata.executable).toBe(newer.executable);
    await expect(f.saved()).resolves.toStrictEqual(before);
    expect(f.tailscale.calls()).toStrictEqual([]);
    expect([...f.gateway.calls(), ...newer.calls()].map(([flag]) => flag)).not.toContain(
      "--request-restart",
    );
    expect(f.runtime).toHaveBeenCalledTimes(1);
    await f.host.shutdown();
  });

  test("a blank connector is gated without lookup, write, restart or outcome", async () => {
    const restart = vi.fn<NonNullable<Setup["restart"]>>();
    const f = await fixture({ restart });
    const before = await f.snapshot();
    const { form, dialog, choose, done } = await linkForm(f, { mode: "connect" });
    expect(form.choices).toContain("Link: Missing: Other computer");
    form.answer("Link: Missing: Other computer");
    const disabled = await dialog();
    expect(disabled.title).toContain("Link is not ready: Missing: Other computer");
    disabled.answer("Back");
    await choose("Back");
    await choose(undefined);
    await done;
    expect(f.host.consents.items).toStrictEqual([]);
    expect(f.host.reports.items).toStrictEqual([]);
    expect(f.tailscale.calls()).toStrictEqual([]);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    await expect(f.snapshot()).resolves.toStrictEqual(before);
  });

  const selfAddress =
    "that address is this computer. Enter the other computer's MagicDNS name or tailnet IP";
  const unknownAddress = "no tailnet computer has the address 100.64.0.9";
  const refusals = [
    {
      title: "a renamed tailnet device is refused before the other computer is looked up",
      name: "mut1ny",
      machine: "laptop",
      mode: "connect",
      host: "dev-01",
      text: driftAdvice("mut1ny", "laptop"),
      calls: [status],
    },
    {
      title: "a different valid label cannot link for the configured machine",
      name: "laptop",
      machine: "desk",
      mode: "listen",
      host: "100.64.0.9",
      text: driftAdvice("laptop", "desk"),
      calls: [status],
    },
    {
      title: "an uppercase equivalent tailnet label does not match",
      name: "DESK",
      machine: "desk",
      mode: "connect",
      host: "dev-01",
      text: driftAdvice("DESK", "desk"),
      calls: [status],
    },
    {
      title: "an extra dot in the self label fails status parsing",
      name: "desk.",
      machine: "desk",
      mode: "connect",
      host: "dev-01",
      text: "Tailscale failed or gave an unexpected answer",
      calls: [status],
    },
    {
      title: "a different xn-- label does not match",
      name: `xn--${"a".repeat(28)}`,
      machine: "desk",
      mode: "connect",
      host: "dev-01",
      text: "but its machine name is desk",
      calls: [status],
    },
    {
      title: "a 33-character tailnet name does not match a 32-character machine",
      name: "d".repeat(33),
      machine: "d".repeat(32),
      mode: "connect",
      host: "dev-01",
      text: `this computer's tailnet name is ${"d".repeat(33)} but its machine name is ${"d".repeat(32)}`,
      calls: [status],
    },
    {
      title: "a listener refuses an IP absent from whois",
      mode: "listen",
      host: "100.64.0.9",
      text: unknownAddress,
      calls: [status, whois("100.64.0.9")],
    },
    {
      title: "a connector refuses an IP absent from whois",
      mode: "connect",
      host: "100.64.0.9",
      text: unknownAddress,
      calls: [status, whois("100.64.0.9")],
    },
    {
      title: "a listener refuses its own IP before whois",
      mode: "listen",
      host: "100.64.0.1",
      text: selfAddress,
      calls: [status],
    },
    {
      title: "a connector refuses its own IP before whois",
      mode: "connect",
      host: "100.64.0.1",
      text: selfAddress,
      calls: [status],
    },
    {
      title: "a name resolving to this computer is refused between ip and whois",
      mode: "connect",
      host: "desk.tail0000.ts.net",
      resolved: "100.64.0.1",
      text: selfAddress,
      calls: [status, lookup("desk.tail0000.ts.net.")],
    },
    {
      title: "a stopped Tailscale refuses Link before any other lookup",
      stopped: true,
      mode: "connect",
      host: "dev-01",
      text: "Tailscale is not running or not logged in. Start Tailscale and log in",
      calls: [status],
    },
  ] as const;

  async function refusedLink(row: (typeof refusals)[number]) {
    const restart = vi.fn<NonNullable<Setup["restart"]>>();
    const f = await fixture({
      machine: "machine" in row ? row.machine : "desk",
      plan: (plan) => ({
        ...plan,
        gateway: {
          ...plan.gateway,
          remote: {
            endpoint: { mode: "listen", address: "100.64.0.1:7443" },
            replyWindowSeconds: 120,
            refreshMilliseconds: 300,
          },
        },
      }),
      restart,
      tailscale: {
        self:
          "stopped" in row
            ? json({ BackendState: "Stopped" })
            : self("name" in row ? row.name : "desk"),
        ip: { stdout: "resolved" in row ? row.resolved : "100.64.0.2" },
        whois: { exitCode: 1 },
      },
    });
    const before = await f.snapshot();
    const { choose, done, result } = await reviewedLink(f, row);
    expect(f.tailscale.calls()).toStrictEqual([]);
    await expect(f.snapshot()).resolves.toStrictEqual(before);
    await choose("Link: Ready");
    await choose("Link");
    await done;
    expect(f.tailscale.calls()).toStrictEqual(row.calls);
    expect(f.host.reports.items).toHaveLength(1);
    const report = storedOutcome(f.host.reports.items[0]?.data);
    expect(report?.ok).toBe(false);
    expect(report?.headline).toMatch(/^✗ Linking failed:/u);
    expect(report?.grant).toBeUndefined();
    expect(result()).toContain("✗ Linking failed:");
    expect(result()).toContain(row.text.replace(". ", "\nNext: "));
    await expect(f.snapshot()).resolves.toStrictEqual(before);
    expect(
      f.gateway.calls().every(([flag]) => ["--version", "--diagnose"].includes(flag ?? "")),
    ).toBe(true);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.acquire).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  }

  test.each(refusals)("$title", refusedLink);

  test("a reviewed relink dispatches once per click even when the same gateway hash is already live", async () => {
    const f = await fixture({
      machine: "dev-02",
      gateway: { restart: { exitCode: 1 } },
      tailscale: { whois: peer("dev-01", "100.64.0.2") },
      plan: (plan) => ({
        ...plan,
        gateway: {
          ...plan.gateway,
          remote: {
            endpoint: { mode: "connect", address: "100.64.0.3:7443" },
            replyWindowSeconds: 120,
            refreshMilliseconds: 300,
          },
        },
      }),
    });
    const socket = await f.openSocket();
    await f.host.start();
    const original = await register(f, socket, 0, f.setup.gatewaySha256);
    await f.host.statuses.matching(({ text }) => text?.includes("✓") === true);
    const restartCalls = () => f.gateway.calls().filter(([flag]) => flag === "--request-restart");
    const first = await reviewedLink(f, { mode: "connect", host: "dev-01" });
    expect(restartCalls()).toStrictEqual([]);
    await first.choose("Link: Ready");
    await first.choose("Link");
    const firstFrame = await Promise.race([
      socket.registration(1),
      first.done.then(() => {
        throw new Error("No guarded registration after restart");
      }),
    ]);
    const hash = await savedHash(f);
    expect(hash).not.toBe(f.setup.gatewaySha256);
    expect(firstFrame.connection).not.toBe(original.connection);
    expect(restartCalls()).toStrictEqual([["--request-restart", f.paths.gateway]]);
    await register(f, socket, 1, hash);
    await first.done;
    await original.connection.closed;
    const advice = "Add the grant to your tailnet policy so dev-01 may use sessions here.";
    const grant = expectedGrant("dev-02", "dev-01", "local");
    const headline = "✓ Linked over Tailscale — connecting to 100.64.0.2:7443";
    reportContains(f, 0, first.result(), headline, advice, grant, "No second request was sent.");
    await expect(f.saved()).resolves.toMatchObject({
      gateway: {
        remote: {
          endpoint: { mode: "connect", address: "100.64.0.2:7443" },
          tailscale: f.tailscale.executable,
          replyWindowSeconds: 120,
          refreshMilliseconds: 300,
        },
      },
    });
    expect(f.tailscale.calls()).toStrictEqual([status, lookup("dev-01"), whois("100.64.0.2")]);
    const second = await reviewedLink(f, { mode: "connect" });
    expect(restartCalls()).toHaveLength(1);
    await second.choose("Link: Ready");
    await second.choose("Link");
    const secondFrame = await register(f, socket, 2, hash, second.done);
    await second.done;
    await firstFrame.connection.closed;
    expect(secondFrame.connection).not.toBe(firstFrame.connection);
    expect(secondFrame.frame.runtimeNonce).not.toBe(firstFrame.frame.runtimeNonce);
    await expect(savedHash(f)).resolves.toBe(hash);
    expect(restartCalls()).toStrictEqual([
      ["--request-restart", f.paths.gateway],
      ["--request-restart", f.paths.gateway],
    ]);
    expect(socket.frames.map(({ frame }) => frame.op)).toStrictEqual([
      "register",
      "register",
      "register",
    ]);
    expect(f.host.consents.items).toStrictEqual(["Link", "Link"]);
    reportContains(f, 1, second.result(), headline, advice, grant, "No second request was sent.");
    await f.host.shutdown();
  });

  test("review leaves a retired link intact, then explicit Link and Remove keep only local participation", async () => {
    const f = await fixture({
      pairing: "owned pairing bytes",
      plan: (plan, oldKey) => {
        const legacy = {
          machineId: "dev-01",
          scopeId: "local",
          permissions: ["discover", "push"] as const,
        };

        return {
          ...plan,
          adapter: { ...plan.adapter, policies: [...plan.adapter.policies, legacy] },
          gateway: {
            ...plan.gateway,
            policies: [
              ...plan.gateway.policies,
              { ...legacy, direction: "incoming" },
              { ...legacy, direction: "outgoing" },
            ],
            remote: {
              machineId: "dev-01",
              endpoint: { mode: "connect", address: "100.64.0.2:7443" },
              privateKey: oldKey,
              peerPublicKey: "a".repeat(64),
            },
          },
        };
      },
    });
    await mkdir(join(f.paths.directory, "pair-old"), { mode: 0o700 });
    await writeFile(f.oldKey, "old key", { mode: 0o600 });
    const before = await f.snapshot();
    await f.host.command("doctor");
    expect(f.host.notifications.items[0]?.message).toContain(
      "✗ Remote link: This link uses retired certificates or keys. Link again over Tailscale",
    );
    const cancel = setupMenu(f);
    const setup = await cancel.dialog();
    expect(setup.title).toContain(
      "This link uses retired certificates or keys. Link again over Tailscale.",
    );
    expect(setup.title).toContain(
      "are no longer used and can be deleted. Setup never deletes them.",
    );
    setup.answer("Continue");
    await cancel.choose("Link a remote computer");
    const link = await cancel.dialog();
    expect(selectOptions(link)).toContain("Connection: Listen on this computer");
    expect(selectOptions(link)).toContain("Other computer: Optional");
    expect(selectOptions(link)).toContain("Port: 7443");
    link.answer("Link: Ready");
    const review = await cancel.dialog();
    expect(review.title).toContain("Old certificate folders");
    review.answer("Back");
    await cancel.choose("Back");
    await cancel.choose(undefined);
    await cancel.done;
    await expect(f.snapshot()).resolves.toStrictEqual(before);
    expect(f.tailscale.calls()).toStrictEqual([]);
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.gateway.calls().filter(([flag]) => flag === "--diagnose")).toStrictEqual([]);
    const migrate = await reviewedLink(f, { mode: "listen" });
    await migrate.choose("Link: Ready");
    await migrate.choose("Link");
    const socket = await Promise.race([
      f.socketReady,
      migrate.done.then(() => {
        throw new Error("Migration closed without activating");
      }),
    ]);
    const active = await register(f, socket, 0, await savedHash(f), migrate.done);
    await migrate.done;
    expect(migrate.result()).toContain("✓ Linked over Tailscale — listening on 100.64.0.1:7443");
    await expect(f.saved()).resolves.toStrictEqual({
      adapter: f.local.adapter,
      gateway: {
        ...f.local.gateway,
        remote: {
          endpoint: { mode: "listen", address: "100.64.0.1:7443" },
          tailscale: f.tailscale.executable,
        },
      },
    });
    expect(f.tailscale.calls()).toStrictEqual([status]);
    const remove = setupMenu(f);
    await remove.choose("Remove the remote link");
    const unlinkReview = await remove.dialog();
    expect(unlinkReview.title).toContain("Your tailnet policy is not changed.");
    unlinkReview.answer("Remove link");
    const replacement = await Promise.race([
      socket.registration(1),
      remove.done.then(() => {
        throw new Error("Unlink closed without activating");
      }),
    ]);
    await register(f, socket, 1, await savedHash(f));
    await remove.done;
    expect(replacement.connection).not.toBe(active.connection);
    expect(storedOutcome(f.host.reports.items[1]?.data)).toMatchObject({
      ok: true,
      headline: "✓ Remote link removed",
    });
    await expect(f.saved()).resolves.toStrictEqual({
      adapter: f.local.adapter,
      gateway: f.local.gateway,
    });
    expect(f.tailscale.calls()).toStrictEqual([status]);
    await expect(readFile(f.oldKey, "utf8")).resolves.toBe("old key");
    await expect(readFile(join(f.paths.directory, "pairing.json"), "utf8")).resolves.toBe(
      "owned pairing bytes",
    );
    expect(f.host.consents.items).toStrictEqual(["Link", "Remove link"]);
    await f.host.shutdown();
  });
});
