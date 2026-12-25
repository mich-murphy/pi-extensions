import { createHash } from "node:crypto";
import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import { plainText } from "./config.js";

function digest(machineId: string, sessionId: string): string {
  return createHash("sha256").update(`${machineId}\n${sessionId}`, "utf8").digest("hex");
}

function sessionKey(peer: Pick<PeerRef, "machineId" | "sessionId">): string {
  return JSON.stringify([peer.machineId, peer.sessionId]);
}

function runtimeKey(peer: PeerRef): string {
  return JSON.stringify([peer.machineId, peer.sessionId, peer.runtimeNonce]);
}

export function sessionHandle(machineId: string, sessionId: string): string {
  return `s-${digest(machineId, sessionId).slice(0, 4)}`;
}

const READABLE = /^(?<name>.+)-(?<id>[0-9a-f]{4,}(?:\/\d+)?)$/u;

function worktreeSlug(label: string): string {
  const [worktree = ""] = label.split(" · ", 1);

  return worktree
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replace(/^-/u, "")
    .slice(0, 32)
    .replace(/-$/u, "");
}

export type Bound = { readonly peer: PeerRef; readonly scopeId: string };

export class Handles {
  private readonly handles = new Map<string, string>();
  private readonly owners = new Map<string, string>();
  private readonly runtimes = new Map<string, Bound>();
  private readonly labels = new Map<string, string>();
  constructor(private readonly labelLimit = 512) {}
  private base(peer: PeerRef): string {
    const key = sessionKey(peer);
    const known = this.handles.get(key);

    if (known !== undefined) {
      return known;
    }

    const hex = digest(peer.machineId, peer.sessionId);
    let length = 4;

    while (length < hex.length && this.owners.has(`s-${hex.slice(0, length)}`)) {
      length += 2;
    }

    const handle = `s-${hex.slice(0, length)}`;
    this.handles.set(key, handle);
    this.owners.set(handle, key);

    return handle;
  }
  private kept(peer: PeerRef): string | undefined {
    const base = this.base(peer);

    for (let count = 1; ; count += 1) {
      const handle = count === 1 ? base : `${base}/${count}`;
      const bound = this.runtimes.get(handle);

      if (bound === undefined) {
        return undefined;
      }

      if (samePeer(bound.peer, peer)) {
        return handle;
      }
    }
  }
  list<T extends Bound>(
    entries: ReadonlyArray<T>,
  ): Array<T & { handle: string; restarted: boolean }> {
    const listed = entries.map((entry) => entry.peer);
    const kept = entries.map((entry) => this.kept(entry.peer));
    const taken = new Set(kept.filter((handle) => handle !== undefined));

    return entries.map((entry, index) => {
      const own = kept[index];
      const handle = own ?? this.vacant(entry.peer, taken, listed);
      taken.add(handle);
      const previous = this.runtimes.get(handle);
      this.runtimes.set(handle, { peer: entry.peer, scopeId: entry.scopeId });

      return { ...entry, handle, restarted: own === undefined && previous !== undefined };
    });
  }
  private vacant(
    peer: PeerRef,
    taken: ReadonlySet<string>,
    listed: ReadonlyArray<PeerRef>,
  ): string {
    const base = this.base(peer);

    for (let count = 1; ; count += 1) {
      const handle = count === 1 ? base : `${base}/${count}`;
      const bound = this.runtimes.get(handle);

      if (
        !taken.has(handle) &&
        (bound === undefined || !listed.some((other) => samePeer(other, bound.peer)))
      ) {
        return handle;
      }
    }
  }
  sender(peer: PeerRef, scopeId: string): string {
    const base = this.base(peer);
    let count = 1;

    for (;;) {
      const handle = count === 1 ? base : `${base}/${count}`;
      const bound = this.runtimes.get(handle);

      if (bound === undefined) {
        this.runtimes.set(handle, { peer, scopeId });

        return handle;
      }

      if (samePeer(bound.peer, peer)) {
        return handle;
      }

      count += 1;
    }
  }
  readable(handle: string): string {
    const name = worktreeSlug(this.labelOf(handle) ?? "");

    return name.length === 0 ? handle : `${name}-${handle.slice(2)}`;
  }
  resolve(handle: string): Bound | undefined {
    const exact = this.runtimes.get(handle);

    if (exact !== undefined) {
      return exact;
    }

    const parts = READABLE.exec(handle)?.groups;

    if (parts === undefined) {
      return undefined;
    }

    const bound = this.runtimes.get(`s-${parts.id}`);
    const label = bound === undefined ? undefined : this.labelFor(bound.peer);

    return label === undefined || worktreeSlug(label) === parts.name ? bound : undefined;
  }
  rememberLabel(peer: PeerRef, label: string): void {
    const clean = plainText(label);

    if (clean.length === 0) {
      return;
    }

    const key = runtimeKey(peer);
    this.labels.delete(key);
    this.labels.set(key, clean);

    if (this.labels.size > this.labelLimit) {
      const oldest = this.labels.keys().next();

      if (oldest.done !== true) {
        this.labels.delete(oldest.value);
      }
    }
  }
  labelFor(peer: PeerRef): string | undefined {
    return this.labels.get(runtimeKey(peer));
  }
  labelOf(handle: string): string | undefined {
    const bound = this.resolve(handle);

    return bound === undefined ? undefined : this.labelFor(bound.peer);
  }
}
