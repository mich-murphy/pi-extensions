import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import type { EnsureGateway } from "../../adapter/client.js";
import type { createAdapterRuntime } from "../../adapter/runtime.js";
import { AdapterSession } from "../../adapter/session.js";
import type { ManagedSetup } from "../../onboarding/managed.js";
import { storedOutcome } from "../../onboarding/menu/progress.js";
import { decodeManaged, parseJson } from "../../onboarding/schema.js";
import { extensionHost, terminalMenu } from "./support.js";
import type { Sandbox, seedManaged, wirePeer } from "./support.js";
import type { MenuScreen } from "./terminal-menu.js";

export type Host = ReturnType<typeof extensionHost>;

export type Socket = Awaited<ReturnType<typeof wirePeer>>;

export type Registration = Awaited<ReturnType<Socket["registration"]>>;

export type Seed = Awaited<ReturnType<typeof seedManaged>>;

export const offline = async (): Promise<string> => {
  throw new Error("Unexpected gateway acquisition");
};

export function runtimeRecorder(
  wrap?: (ensure: EnsureGateway | undefined) => EnsureGateway | undefined,
) {
  const sessions: Array<AdapterSession> = [];
  const disposed: Array<AdapterSession> = [];
  const waits: Array<number> = [];
  const runtime: typeof createAdapterRuntime = async (
    config,
    peer,
    pi,
    context,
    ensure,
    start = true,
  ) => {
    const session = new AdapterSession(
      config,
      peer,
      pi,
      context,
      () => undefined,
      wrap === undefined ? ensure : wrap(ensure),
      async (milliseconds) => {
        waits.push(milliseconds);
      },
    );
    sessions.push(session);
    if (start) {
      void session.start();
    }
    return {
      session,
      dispose: async () => {
        disposed.push(session);
        session.close();
      },
    };
  };
  return { runtime, sessions, disposed, waits };
}

export function hostFor(
  box: Sandbox,
  options: Partial<NonNullable<Parameters<typeof extensionHost>[1]>> = {},
) {
  return extensionHost(box, {
    ...options,
    setup: { backend: { acquire: offline }, description: "Sandbox gateway", ...options.setup },
  });
}

export function accept({ frame, reply }: Registration, machineId: string, scopes = frame.scopeIds) {
  const identity = { machineId, sessionId: frame.sessionId, runtimeNonce: frame.runtimeNonce };
  reply({ tag: "ok", value: { peer: identity, scopeIds: scopes } });
  return identity;
}

export async function attach(host: Host, socket: Socket, index: number, seed: Seed) {
  await host.start();
  const registration = await socket.registration(index);
  expect(registration.frame.expectedConfigSha256).toBe(seed.setup.gatewaySha256);
  const peer = accept(registration, seed.config.machineId);
  await host.statuses.matching(({ text }) => text?.includes("✓") === true);
  return { ...registration, peer };
}

export async function status(host: Host) {
  await host.command("status");
  return host.notifications.items.at(-1)?.message ?? "";
}

export async function inOrder<T>(
  items: ReadonlyArray<T>,
  run: (item: T, index: number) => Promise<void>,
) {
  let pending = Promise.resolve();
  for (const [index, item] of items.entries()) {
    pending = pending.then(async () => run(item, index));
  }
  await pending;
}

export function edit(host: Host, path: ReadonlyArray<string>, command = "setup") {
  const menu = terminalMenu();
  const done = host.command(command, menu);
  const choose = inOrder(path, async (choice, index) => {
    const dialog = await Promise.race([
      menu.screen(index),
      done.then(() => {
        throw new Error(`Menu closed before ${choice}`);
      }),
    ]);
    dialog.answer(choice);
  });
  return { menu, choose, done, next: async () => menu.screen(path.length) };
}

export async function answer(dialog: Promise<MenuScreen>, choice: string | undefined) {
  const open = await dialog;
  open.answer(choice);
}

export async function waitFailure(work: Promise<unknown>) {
  return work.then(() => undefined, String);
}

export function required<T>(value: T | undefined): T {
  assert(value !== undefined);
  return value;
}

export async function action(host: Host, path: ReadonlyArray<string>) {
  const index = host.reports.items.length;
  const { choose, done } = edit(host, path);
  await choose;
  return {
    done,
    outcome: async () => {
      await done;
      expect(host.reports.items).toHaveLength(index + 1);
      const outcome = storedOutcome(host.reports.items[index]?.data);
      return required(outcome);
    },
  };
}

export async function admission(socket: Socket, index: number, done: Promise<void>) {
  return Promise.race([
    socket.registration(index),
    done.then(() => {
      throw new Error("Action completed before guarded admission");
    }),
  ]);
}

export async function settingsBytes({ adapter, metadata, gateway, installed }: Seed["paths"]) {
  return Promise.all([adapter, metadata, gateway, installed].map(async (file) => readFile(file)));
}

export async function recordAt({ metadata }: Seed["paths"]): Promise<ManagedSetup> {
  return decodeManaged(parseJson(await readFile(metadata, "utf8")));
}

export const activate = ["Activate saved configuration", "Connect and activate: Ready"];

export async function expectAdmission(
  socket: Socket,
  index: number,
  done: Promise<void>,
  expected: { hash: string; nonce?: string; scopes?: ReadonlyArray<string>; label?: string },
) {
  const registration = await admission(socket, index, done);
  expect(registration.frame.expectedConfigSha256).toBe(expected.hash);
  if (expected.nonce !== undefined) {
    assert.equal(registration.frame.runtimeNonce, expected.nonce);
  }
  if (expected.scopes !== undefined) {
    assert.deepEqual(registration.frame.scopeIds, expected.scopes);
  }
  if (expected.label !== undefined) {
    assert(registration.frame.label.endsWith(` · ${expected.label}`));
  }
  return registration;
}
