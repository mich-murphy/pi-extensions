import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, oneOf, optional, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.js";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings";
import { MessageAliases } from "../adapter/aliases.js";
import { decodeConfiguration, plainText } from "../adapter/config.js";
import { Handles } from "../adapter/handles.js";
import type { Bound } from "../adapter/handles.js";
import { composeLabel } from "../adapter/label.js";
import type { PeerRef } from "../protocol/schema.js";

const settings = propertySettings(200);

const runtimes: Array<PeerRef> = ["x", "y"].flatMap((sessionId) =>
  ["1", "2", "3", "4"].map((nonce) => ({
    machineId: "beta",
    sessionId,
    runtimeNonce: nonce.repeat(32),
  })),
);

const same = (left: PeerRef, right: PeerRef) =>
  left.sessionId === right.sessionId && left.runtimeNonce === right.runtimeNonce;

type Model = { bound: Map<string, PeerRef>; owner: Map<string, string> };

function handleOf(bound: ReadonlyMap<string, PeerRef>, peer: PeerRef): string | undefined {
  return [...bound].find(([, runtime]) => same(runtime, peer))?.[0];
}

function bind(model: Model, handle: string, peer: PeerRef): void {
  const owner = model.owner.get(handle);
  assert(
    owner === undefined || owner === peer.sessionId,
    `${handle} was reused for another session`,
  );
  model.owner.set(handle, peer.sessionId);
  model.bound.set(handle, peer);
}

function listStep(handles: Handles, model: Model, indices: ReadonlyArray<number>): void {
  const listed = indices.flatMap((index) => {
    const peer = runtimes[index];

    return peer === undefined ? [] : [peer];
  });

  const before = new Map(model.bound);
  const result = handles.list(listed.map((peer) => ({ peer, scopeId: "team" })));
  const shown = result.map((entry) => entry.handle);
  assert.equal(new Set(shown).size, shown.length, "one listing showed a handle twice");

  for (const entry of result) {
    const kept = handleOf(before, entry.peer);
    assert(kept === undefined || kept === entry.handle, "a listed runtime lost its handle");
    const previous = before.get(entry.handle);
    const replaced = previous !== undefined && !same(previous, entry.peer);
    assert.equal(entry.restarted, replaced, "restarted does not match a replaced runtime");
    assert(
      !replaced || !listed.some((peer) => same(peer, previous)),
      "a handle was taken from a runtime that is still listed",
    );
    bind(model, entry.handle, entry.peer);
  }
}

function senderStep(handles: Handles, model: Model, index: number): void {
  const peer = runtimes[index];
  assert(peer);
  const before = new Map(model.bound);
  const handle = handles.sender(peer, "team");
  const kept = handleOf(before, peer);
  assert(kept === undefined || kept === handle, "a known sender got a different handle");
  assert(kept !== undefined || !before.has(handle), "a new sender took a bound handle");
  bind(model, handle, peer);
}

function assertHandleTrace(tc: TestCase): void {
  const handles = new Handles();
  const model: Model = { bound: new Map(), owner: new Map() };
  const steps = tc.draw(integers({ minValue: 1, maxValue: 12 }), "steps");

  for (let step = 0; step < steps; step += 1) {
    if (tc.draw(integers({ minValue: 0, maxValue: 3 }), `kind${step}`) === 3) {
      const index = tc.draw(
        integers({ minValue: 0, maxValue: runtimes.length - 1 }),
        `from${step}`,
      );

      senderStep(handles, model, index);
    } else {
      const indices = tc.draw(
        arrays(integers({ minValue: 0, maxValue: runtimes.length - 1 }), {
          unique: true,
          maxSize: 5,
        }),
        `listed${step}`,
      );

      listStep(handles, model, indices);
    }

    for (const [handle, peer] of model.bound) {
      assert.deepEqual(handles.resolve(handle)?.peer, peer, `${handle} resolves elsewhere`);
    }
  }
}

const hostile = ["‮", "⁦⁩", " ", "\u001b[31m", "a\nb", "界😀é", "a/b", "n".repeat(130)];
const piece = oneOf(text({ maxSize: 40 }), sampledFrom(hostile));

function acceptsLabel(label: string): boolean {
  try {
    decodeConfiguration({
      machineId: "alpha",
      socketPath: "/tmp/pi.sock",
      scopeIds: ["team"],
      label,
      policies: [],
    });

    return true;
  } catch {
    return false;
  }
}

function assertLabelPriority(
  label: string,
  location: string,
  configured: string,
  sessionName: string,
): void {
  const worktree = plainText(location);
  const name = plainText(sessionName);

  if (worktree.length > 0) {
    assert(
      Buffer.byteLength(worktree) > 128 || label.startsWith(worktree),
      "the worktree name was dropped or moved though it fits",
    );
    const pair = `${worktree} · ${name}`;
    assert(
      name.length === 0 ||
        name === worktree ||
        Buffer.byteLength(pair) > 128 ||
        label.startsWith(pair),
      "the session name was dropped though it fits",
    );

    return;
  }

  if (acceptsLabel(configured)) {
    const visible = plainText(configured);
    assert(visible.length > 0, "the config accepted a label with no visible text");
    assert(
      name.length > 0 || label.startsWith(visible),
      "the configured label was cut or replaced",
    );
  }
}

function assertLabel(tc: TestCase): void {
  const configured = tc.draw(piece, "configured");
  const sessionName = tc.draw(optional(piece), "sessionName");
  const repo = tc.draw(piece, "repo");
  const worktree = tc.draw(optional(piece), "worktree");
  const parent = tc.draw(optional(piece), "parent");
  const branch = tc.draw(optional(piece), "branch");
  const cwd = repo.length === 0 ? "/" : `/work/${repo}`;

  const label = composeLabel({
    configured,
    machineId: "alpha",
    cwd,
    worktree: worktree ?? undefined,
    sessionName: sessionName ?? undefined,
    parentSession: parent === null ? undefined : `/sessions/2026_${parent}.jsonl`,
    branch: branch ?? undefined,
  });

  assert(Buffer.byteLength(label) <= 128, "the label is over 128 bytes");
  assert(label.length > 0, "the label is empty");
  assert.equal(plainText(label), label, "the label has control, bidi or repeated whitespace");
  const expectedLocation = plainText(worktree ?? "") || plainText(basename(cwd));
  assertLabelPriority(label, expectedLocation, configured, sessionName ?? "");
}

describe("Hegel session identity properties", () => {
  test(
    "handles stay with listed runtimes, are never reused across sessions, and restarted means replaced",
    { timeout: propertyTimeout(30_000) },
    () => {
      assertHegel(settings, (tc) => {
        assertHandleTrace(tc);
      });
    },
  );
  test(
    "a label fits 128 bytes on one plain line and keeps the worktree name first",
    { timeout: propertyTimeout(30_000) },
    () => {
      assertHegel(settings, (tc) => {
        assertLabel(tc);
      });
    },
  );
});

const collisionSessions = ["collision-59226", "collision-72697", "collision-82180"];
const handleReach = [
  "four to six",
  "six to eight",
  "cross-machine session",
  "retained and replaced",
] as const;

function scopedEntry(machineId: string, sessionId: string, nonce: string, scopeId: string): Bound {
  return { peer: { machineId, sessionId, runtimeNonce: nonce.repeat(32) }, scopeId };
}

function assertCollisionTrace(tc: TestCase, hit: (label: (typeof handleReach)[number]) => void) {
  const start = tc.draw(integers({ minValue: 0, maxValue: 2 }), "rotation");
  const scope = tc.draw(sampledFrom(["team", "other"]), "initial scope");
  const nextScope = scope === "team" ? "other" : "team";
  const entries = [...collisionSessions.slice(start), ...collisionSessions.slice(0, start)].map(
    (sessionId) => scopedEntry("beta", sessionId, "1", scope),
  );
  const base = entries[0];
  assert(base);
  const elsewhere = scopedEntry("gamma", base.peer.sessionId, "1", nextScope);
  const second = scopedEntry("beta", base.peer.sessionId, "2", scope);
  const handles = new Handles();
  const listed = handles.list([...entries, elsewhere, second]);
  assertCollisionBases(listed);
  hit("four to six");
  hit("six to eight");
  const otherDigest = createHash("sha256")
    .update([elsewhere.peer.machineId, elsewhere.peer.sessionId].join("\n"))
    .digest("hex");
  assert.equal(listed[3]?.handle, `s-${otherDigest.slice(0, 4)}`);
  hit("cross-machine session");
  assertReordered(handles, listed, nextScope);
  hit("retained and replaced");
}

type ListedBinding = Bound & { handle: string; restarted: boolean };

function assertCollisionBases(listed: ReadonlyArray<ListedBinding>) {
  for (const [index, entry] of listed.slice(0, 3).entries()) {
    const { machineId, sessionId } = entry.peer;
    const hex = createHash("sha256").update([machineId, sessionId].join("\n")).digest("hex");
    assert.equal(hex.slice(0, 6), "ea721c");
    assert.equal(entry.handle, `s-${hex.slice(0, 4 + 2 * index)}`);
  }
  assert.equal(new Set(listed.map(({ handle }) => handle)).size, listed.length);
}

function assertReordered(
  handles: Handles,
  previous: ReadonlyArray<ListedBinding>,
  scopeId: string,
) {
  const [first, ...kept] = previous;
  assert(first);
  const replacement = scopedEntry(first.peer.machineId, first.peer.sessionId, "3", scopeId);
  const reversed = kept.toReversed();
  const roster = [...reversed.map(({ peer }) => ({ peer, scopeId })), replacement];
  const relisted = handles.list(roster);
  for (const [index, entry] of relisted.entries()) {
    const prior: ListedBinding = reversed[index] ?? first;
    assert.equal(entry.handle, prior.handle);
    assert.equal(entry.restarted, prior === first);
    assert.deepStrictEqual(handles.resolve(entry.handle), roster[index]);
  }
}

const aliasReach = [
  "retired prefix challenged",
  "evicted id reintroduced",
  "multiple prefix growth",
] as const;

function aliasLedger(limit: number) {
  const history = new Map<string, string>();
  const active = new Map<string, string>();
  const aliases = new MessageAliases(limit);
  return (id: string) => {
    const previouslyActive = active.get(id);
    const alias = aliases.aliasMessage(id);
    assert(id.startsWith(alias.slice(2)));
    assert.equal(history.get(alias) ?? id, id, "a displayed alias was reassigned");
    if (previouslyActive === undefined) {
      active.set(id, alias);
      const oldest = active.keys().next().value;
      if (oldest !== undefined && active.size > limit) {
        active.delete(oldest);
      }
    } else {
      assert.equal(alias, previouslyActive);
    }
    history.set(alias, id);
    for (const [shown, owner] of history) {
      const display = { kind: "message" };
      assert.deepStrictEqual(
        aliases.resolve(shown),
        active.get(owner) === shown ? display : undefined,
      );
      assert.equal(aliases.resolve(owner), undefined);
    }
    return alias;
  };
}

function assertAliasTrace(tc: TestCase, hit: (label: (typeof aliasReach)[number]) => void) {
  const common = tc.draw(integers({ minValue: 0, maxValue: 0xff_ff_ff }), "shared prefix");
  const limit = tc.draw(integers({ minValue: 1, maxValue: 3 }), "alias capacity");
  const tail = tc.draw(
    arrays(integers({ minValue: 0, maxValue: 7 }), { maxSize: 10 }),
    "extra ids",
  );
  const id = (serial: number) =>
    `${common.toString(16).padStart(6, "0")}${serial.toString(16).padStart(2, "0")}`.padEnd(
      32,
      "0",
    );
  const show = aliasLedger(limit);
  const first = show(id(0));
  const second = show(id(1));
  const third = show(id(2));
  assert.deepStrictEqual([first.length, second.length, third.length], [6, 8, 10]);
  hit("multiple prefix growth");
  show(id(3));
  hit("retired prefix challenged");
  assert.notEqual(show(id(0)), first);
  hit("evicted id reintroduced");
  for (const serial of tail) {
    show(id(serial));
  }
}

describe("handle collisions and retired aliases", () => {
  test("colliding handles retain exact runtime and scope bindings across machines and relists", async () =>
    reachRun(propertySettings(), handleReach, assertCollisionTrace));

  test("eviction and reintroduction never reassign a displayed alias to a different raw id", async () =>
    reachRun(propertySettings(), aliasReach, assertAliasTrace));
});
