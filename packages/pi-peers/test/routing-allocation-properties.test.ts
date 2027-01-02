import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.js";
import { MessageAliases } from "../adapter/aliases.js";
import { Handles } from "../adapter/handles.js";
import type { Bound } from "../adapter/handles.js";
import { connectLabel } from "../adapter/label.js";
import { config, remotePeer } from "./support/frames.js";
import { sandbox } from "./support/sandbox.js";

const sessions = ["same", "other"] as const;
const identities = sessions.flatMap((sessionId) =>
  ["1", "2", "3", "4"].map((nonce) => remotePeer({ sessionId, runtimeNonce: nonce.repeat(32) })),
);
const bases = { same: "s-c54c", other: "s-8e03" };
const scopes = sampledFrom(["team", "other"]);

function externalHandle(base: string, index: number): string {
  return index === 0 ? base : `${base}/${index + 1}`;
}

function sameRuntime(left: Bound, right: Bound) {
  return (
    left.peer.runtimeNonce === right.peer.runtimeNonce &&
    left.peer.sessionId === right.peer.sessionId
  );
}

function modelSender(slots: Array<Bound>, entry: Bound) {
  const retained = slots.findIndex((slot) => sameRuntime(entry, slot));
  return retained < 0 ? slots.push(entry) - 1 : retained;
}

function modelList(slots: Array<Bound>, entries: Array<Bound>) {
  const absent = [...slots.keys()].filter(
    (index) =>
      !entries.some((entry) => entry.peer.runtimeNonce === slots[index]?.peer.runtimeNonce),
  );
  return entries.map((entry) => {
    const retained = slots.findIndex((slot) => sameRuntime(entry, slot));
    const previousLength = slots.length;
    const index = retained < 0 ? (absent.shift() ?? previousLength) : retained;
    slots[index] = entry;
    return { index, restarted: retained < 0 && index < previousLength };
  });
}

function assertBindings(handles: Handles, slots: Record<(typeof sessions)[number], Array<Bound>>) {
  for (const owner of sessions) {
    for (const [slot, binding] of slots[owner].entries()) {
      expect(handles.resolve(externalHandle(bases[owner], slot))).toStrictEqual(binding);
    }
    expect(handles.resolve(externalHandle(bases[owner], slots[owner].length))).toBeUndefined();
  }
}

function assertHandleHistory(tc: TestCase) {
  const steps = tc.draw(
    arrays(
      tuples(
        sampledFrom(identities),
        scopes,
        arrays(sampledFrom(identities), {
          maxSize: 5,
          uniqueBy: (peer) => `${peer.sessionId}:${peer.runtimeNonce}`,
        }),
        scopes,
      ),
      { minSize: 1, maxSize: 12 },
    ),
    "sender and roster changes",
  );
  const handles = new Handles();
  const slots: Record<(typeof sessions)[number], Array<Bound>> = { same: [], other: [] };
  for (const [peer, scopeId, listed, listedScope] of steps) {
    const session = peer.sessionId === "same" ? "same" : "other";
    const index = modelSender(slots[session], { peer, scopeId });
    expect(handles.sender(peer, scopeId)).toBe(externalHandle(bases[session], index));
    assertBindings(handles, slots);
    const expected = new Map<Bound["peer"], Bound & { handle: string; restarted: boolean }>();
    for (const owner of sessions) {
      const group = listed
        .filter((item) => item.sessionId === owner)
        .map((item) => ({ peer: item, scopeId: listedScope }));
      const assignments = modelList(slots[owner], group);
      for (const [position, assignment] of assignments.entries()) {
        const entry = group[position];
        assert(entry);
        expected.set(entry.peer, {
          ...entry,
          handle: externalHandle(bases[owner], assignment.index),
          restarted: assignment.restarted,
        });
      }
    }
    expect(
      handles.list(listed.map((entry) => ({ peer: entry, scopeId: listedScope }))),
    ).toStrictEqual(listed.map((entry) => expected.get(entry)));
    assertBindings(handles, slots);
  }
}

function assertAliasHistory(tc: TestCase) {
  const capacity = tc.draw(integers({ minValue: 1, maxValue: 3 }), "live capacity");
  const serials = tc.draw(
    arrays(integers({ minValue: 0, maxValue: 4 }), { maxSize: 10 }),
    "repeated IDs with a shared prefix",
  );
  const aliases = new MessageAliases(capacity);
  const history = new Set<string>();
  const live: Array<{ id: string; alias: string }> = [];
  for (const serial of serials) {
    const id = `abcd12${String(serial).padStart(2, "0")}${"a".repeat(24)}`;
    const active = live.find((row) => row.id === id);
    const candidates = Array.from({ length: 15 }, (_, i) => `m-${id.slice(0, (i + 2) * 2)}`);
    const expected = active?.alias ?? candidates.find((candidate) => !history.has(candidate));
    expect(aliases.aliasMessage(id)).toBe(expected);
    if (active === undefined && expected !== undefined) {
      history.add(expected);
      live.push({ id, alias: expected });
      live.splice(0, Math.max(0, live.length - capacity));
    }
    for (const alias of history) {
      expect(aliases.resolve(alias)).toStrictEqual(
        live.some((row) => row.alias === alias) ? { kind: "message" } : undefined,
      );
    }
  }
}

const parts = sampledFrom([
  "a",
  "é",
  "界",
  "😀",
  " · ",
  " \t ",
  "\u001b",
  "\u0085",
  "\u202e",
  "\ud800",
]);
const cleaned = {
  " \t ": " ",
  "\u001b": " ",
  "\u0085": " ",
  "\u202e": " ",
  "\ud800": "�",
} as Record<string, string>;
const toClean = (glyphs: Array<string>) =>
  glyphs
    .map((glyph) => cleaned[glyph] ?? glyph)
    .join("")
    .trim()
    .replaceAll(/ +/gu, " ");
const fits = (value: string) => Buffer.byteLength(value, "utf8") <= 128;

async function labelWithExpected(tc: TestCase) {
  const [location, session, configured] = tc.draw(
    tuples(
      arrays(parts, { maxSize: 100 }),
      arrays(parts, { maxSize: 70 }),
      arrays(parts, { maxSize: 35 }),
    ),
    "label parts",
  );
  const ordered = [
    ...new Set([toClean(location), toClean(session), toClean(configured), "derived from s-2971"]),
  ].filter((part) => part !== "");
  const intact = ordered
    .map((_part, index) => ordered.slice(0, index + 1).join(" · "))
    .findLast((prefix) => fits(prefix));
  const leading = (ordered[0] ?? "").match(/./gu) ?? [];
  const clipped = leading
    .map((_glyph, index) => `${leading.slice(0, index + 1).join("")}…`)
    .findLast((prefix) => fits(prefix));
  const cwd = `/${location.join("")}`;
  const label = await connectLabel(config({ label: configured.join("") }), {
    getCwd: () => cwd,
    getSessionName: () => session.join(""),
    getHeader: () => ({
      type: "session",
      id: "child",
      timestamp: "2025-01-01T00:00:00.000Z",
      cwd,
      parentSession: "/sessions/t_abc.jsonl",
    }),
  });
  return { label, expected: intact ?? clipped };
}

describe("Generated routing histories", () => {
  test("keeps exact handle bindings across interleaved senders and rosters", () => {
    assertHegel(propertySettings(70), assertHandleHistory);
  });

  test("resolves only active aliases after arbitrary small FIFO histories", () => {
    assertHegel(propertySettings(70), assertAliasHistory);
  });

  test("retains the longest fitting prefix of mixed Unicode label parts", async () => {
    const box = await sandbox();
    box.setEnv("PATH", box.home);
    await new Hegel(async (tc) => {
      const { label, expected } = await labelWithExpected(tc);
      expect(label).toBe(expected);
    })
      .settings(propertySettings(70))
      .run();
  });
});
