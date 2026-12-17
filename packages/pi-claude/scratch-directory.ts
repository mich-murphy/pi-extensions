import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errnoCode } from "../shared/errno";

export type ScratchSession = Pick<
  ExtensionContext["sessionManager"],
  "getSessionFile" | "getSessionId" | "getHeader"
>;
type ScratchState = { token: string; warned: boolean };

const stateKey = Symbol.for("pi-claude.scratch-state");
const shared: typeof globalThis & { [stateKey]?: WeakMap<object, ScratchState> } = globalThis;
shared[stateKey] ??= new WeakMap();
const states = shared[stateKey];

function scratchState(session: ScratchSession): ScratchState {
  const header = session.getHeader() ?? session;
  const existing = states.get(header);
  if (existing !== undefined) {
    return existing;
  }

  const state = { token: randomUUID(), warned: false };
  states.set(header, state);

  return state;
}

function mkdirPrivate(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw error;
    }
  }
}

function isPrivateDirectory(path: string, uid: number | undefined, create: boolean): boolean {
  if (create) {
    mkdirPrivate(path);
  }
  const stat = lstatSync(path);

  return (
    stat.isDirectory() &&
    (uid === undefined || (stat.uid === uid && (stat.mode & 0o7777) === 0o700))
  );
}

function isProtectedRoot(path: string): boolean {
  const stat = lstatSync(path);

  return (
    stat.isDirectory() &&
    stat.uid === 0 &&
    ((stat.mode & 0o022) === 0 || (stat.mode & 0o1000) !== 0)
  );
}

function scratchAt(
  root: string,
  uid: number | undefined,
  key: string,
  create: boolean,
): string | undefined {
  try {
    const base = realpathSync(root);
    const parent = join(base, `pi-claude-${uid ?? "user"}`);
    const path = join(parent, key);
    if (
      Buffer.byteLength(join(path, "tmux.sock")) >= 104 ||
      (uid !== undefined && !isProtectedRoot(base)) ||
      !isPrivateDirectory(parent, uid, create) ||
      !isPrivateDirectory(path, uid, create)
    ) {
      return undefined;
    }

    return path;
  } catch {
    return undefined;
  }
}

function findScratchDirectory(key: string): string | undefined {
  const uid = process.getuid?.();
  const roots = uid === undefined ? [tmpdir()] : ["/tmp", "/var/tmp"];

  for (const create of [false, true]) {
    for (const root of roots) {
      const path = scratchAt(root, uid, key, create);
      if (path !== undefined) {
        return path;
      }
    }
  }

  return undefined;
}

export function prepareScratchDirectory(
  session: ScratchSession,
  warn: (message: string) => void,
): string | undefined {
  const state = scratchState(session);
  const identity = JSON.stringify([
    session.getSessionFile() ?? state.token,
    session.getSessionId(),
  ]);
  const key = createHash("sha256").update(identity).digest("hex").slice(0, 32);
  const path = findScratchDirectory(key);
  if (path === undefined && !state.warned) {
    state.warned = true;
    warn(
      "Pi session scratch directory unavailable: could not prepare a private, socket-safe temporary directory.",
    );
  }

  return path;
}
