import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId } from "../fingerprint.ts";
import { appendEvent, parseLedger, readLedger } from "../ledger.ts";
import type { EventDraft, LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, report, resolveEvent, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_NOTE_TYPE } from "./names.ts";

const currentGroup = groupId("pi-claude", "read: ENOENT");
const anchor = signal({ n: 1, session: "anchor" });
const resolve = resolveEvent(2, currentGroup);
const open = { type: "reopen", group: currentGroup, reason: "Seen again" } satisfies EventDraft;
const signalDraft = {
  type: "signal",
  tool: "read",
  owner: "pi-claude",
  fingerprint: "read: ENOENT",
  session: "marker",
  error: "synthetic diagnostic",
} satisfies EventDraft;

function lines(events: ReadonlyArray<LedgerEvent>): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

async function withLedger<T>(run: (file: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "pi-feedback-properties-"));
  try {
    return await run(join(root, "ledger.jsonl"), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const damaged = {
  truncated: (row: LedgerEvent) => JSON.stringify(row).slice(0, -1),
  foreign: (row: LedgerEvent) => JSON.stringify({ ...row, type: "other" }),
  schema: (row: LedgerEvent) => JSON.stringify({ ...row, at: "yesterday" }),
  primitive: () => "null",
};
const damageKinds = ["truncated", "foreign", "schema", "primitive"] as const;

async function appendPastDamage(tail: string) {
  return withLedger(async (file) => {
    const prefix = `${lines([anchor])}${tail}`;
    await writeFile(file, prefix);
    const clock = fakeClock(10);
    const first = await appendEvent(file, signalDraft, clock);
    const second = await appendEvent(file, { ...signalDraft, session: "second" }, clock);
    const raw = await readFile(file, "utf8");
    const expected = { events: [anchor, first, second] as const, skipped: 1 };
    return { retainedPrefix: raw.startsWith(prefix), raw, saved: await readLedger(file), expected };
  });
}

function markerPosition(at: number, count: number) {
  if (at === 0) {
    return "marker at start";
  }
  return at === count - 1 ? "marker at end" : "marker in middle";
}

function growthEvents(count: number, batch: number, at: number): ReadonlyArray<LedgerEvent> {
  return Array.from({ length: count }, (_, i) =>
    signal({
      n: 10 + batch * 100 + i,
      session: `new-${batch}-${i}`,
      fingerprint: i === at ? `marker-${batch}` : "another fingerprint",
    }),
  );
}

const invalidKinds = [
  "commit length",
  "commit case",
  "layer",
  "group",
  "tool length",
  "tool alphabet",
  "owner",
  "id",
  "impact",
] as const;

function invalidClock(kind: (typeof invalidKinds)[number]) {
  return kind === "id" ? { ...fakeClock(), id: () => "not-a-uuid" } : fakeClock();
}

function drawInvalidDraft(tc: TestCase, kind: (typeof invalidKinds)[number]): EventDraft {
  const lowerHex = "a".repeat(tc.draw(sampledFrom([6, 41]), "invalid commit length"));
  const resolution = {
    type: "resolve",
    group: currentGroup,
    layer: "test",
    commit: "abc1234",
  } satisfies EventDraft;
  const invalidLayer = { ...resolution };
  const invalid = {
    "commit length": { ...resolution, commit: lowerHex },
    "commit case": { ...resolution, commit: "Abc1234" },
    layer: Object.assign(invalidLayer, { layer: "comments" }),
    group: { ...open, group: `${currentGroup}0` },
    "tool length": { ...signalDraft, tool: "t".repeat(129) },
    "tool alphabet": { ...signalDraft, tool: "read/child" },
    owner: { ...signalDraft, owner: "a".repeat(215) },
    id: signalDraft,
    impact: Object.assign(report({ n: 9, session: "invalid" }), { impact: "unknown" }),
  };
  return invalid[kind];
}

const clipFields = ["error", "fingerprint", "actual", "reason"] as const;
const clipLengths = { 1999: "below limit", 2000: "at limit", 2001: "over limit" } as const;

function clipExpected(text: string): string {
  return text.length > 2000 ? `${text.slice(0, 1679)}…${text.slice(-320)}` : text;
}

describe("feedback ledger properties", () => {
  test("isolates invalid JSONL rows from later valid rows, even at unterminated EOF", async () =>
    reachRun(propertySettings(), damageKinds, (tc, hit) => {
      const rows = tc.draw(arrays(sampledFrom(damageKinds), { minSize: 1, maxSize: 8 }), "damage");
      const separator = tc.draw(sampledFrom(["\n", "\r\n"]), "line ending");
      const blank = tc.draw(sampledFrom(["", " \t"]), "blank row");
      const accepted = rows.map((_, i) => report({ n: i + 10, session: `session-${i}` }));
      const raw = rows.flatMap((kind, i) => {
        hit(kind);
        return [
          damaged[kind](signal({ n: i + 100, session: "invalid" })),
          blank,
          JSON.stringify(accepted[i]),
        ];
      });
      expect(parseLedger([JSON.stringify(anchor), ...raw].join(separator))).toStrictEqual({
        events: [anchor, ...accepted],
        skipped: rows.length,
      });
    }));

  test(
    "preserves acknowledged appends after any terminated truncated row",
    async () =>
      reachRun(propertySettings(), [], async (tc) => {
        const row = JSON.stringify(anchor);
        const cut = tc.draw(integers({ minValue: 1, maxValue: row.length - 1 }), "cut position");
        const { retainedPrefix, saved, expected } = await appendPastDamage(
          `${row.slice(0, cut)}\n`,
        );
        expect(retainedPrefix).toBe(true);
        expect(saved).toStrictEqual(expected);
      }),
    propertyTimeout(5000),
  );

  test("preserves existing bytes and both appends after a torn row without a newline", async () => {
    const tail = "{";
    const { raw, saved, expected } = await appendPastDamage(tail);
    const [original, first, second] = expected.events;
    expect(saved).toStrictEqual(expected);
    expect(raw).toBe(`${lines([original])}${tail}\n${lines([first, second])}`);
  });

  test(
    "reads old controls and every new row after successive ledger growth",
    async () =>
      reachRun(
        propertySettings(),
        ["marker at start", "marker in middle", "marker at end"],
        async (tc, hit) => {
          const counts = tc.draw(
            arrays(integers({ minValue: 3, maxValue: 12 }), { minSize: 2, maxSize: 4 }),
            "batch sizes",
          );
          await withLedger(async (file) => {
            const events = [anchor, resolve];
            await writeFile(file, lines(events));
            for (const [batch, count] of counts.entries()) {
              const at = tc.draw(integers({ minValue: 0, maxValue: count - 1 }), "marker index");
              hit(markerPosition(at, count));
              const next = growthEvents(count, batch, at);
              await appendFile(file, lines(next));
              events.push(...next);
              const saved = await readLedger(file);
              expect(saved).toStrictEqual({ events, skipped: 0 });
              expect(
                deriveGroups(saved.events).find((group) => group.id === currentGroup),
              ).toMatchObject({ status: "resolved", records: 0 });
            }
          });
        },
      ),
    propertyTimeout(5000),
  );

  test(
    "rejects near-miss event drafts and stamps without changing existing bytes",
    async () =>
      reachRun(propertySettings(), invalidKinds, async (tc, hit) => {
        const kind = tc.draw(sampledFrom(invalidKinds), "invalid field");
        const draft = drawInvalidDraft(tc, kind);
        const clock = invalidClock(kind);
        await withLedger(async (file) => {
          const commit = "a".repeat(tc.draw(sampledFrom([7, 40]), "valid commit length"));
          await appendEvent(
            file,
            { type: "resolve", group: currentGroup, layer: "test", commit },
            fakeClock(20),
          );
          const prefix = await readFile(file);
          await expect(appendEvent(file, draft, clock)).rejects.toThrow(TypeError);
          await expect(readFile(file)).resolves.toStrictEqual(prefix);
          hit(kind);
        });
      }),
    propertyTimeout(5000),
  );

  test(
    "keeps well-formed diagnostic ends and bash status within the ledger field limit",
    async () =>
      reachRun(propertySettings(), [], async (tc) => {
        const astral = tc.draw(sampledFrom(["🌱", "𐍈", "🛠"]), "astral character");
        const status = tc.draw(
          sampledFrom([
            "Command exited with code 1",
            "Command timed out after 10 seconds",
            "Command aborted",
          ]),
          "bash status",
        );
        const extra = tc.draw(integers({ minValue: 0, maxValue: 300 }), "middle padding");
        const error = `${"h".repeat(1678)}${astral}${"m".repeat(318 + extra)}${astral}${"t".repeat(317 - status.length)}\n\n${status}`;
        await withLedger(async (file) => {
          const saved = await appendEvent(
            file,
            { ...signalDraft, tool: "bash", error },
            fakeClock(),
          );
          assert.equal(saved.type, "signal");
          const clipped = saved.error;
          expect(clipped.isWellFormed()).toBe(true);
          expect(clipped.length).toBeLessThanOrEqual(2000);
          const [head = "", tail = "", ...more] = clipped.split("…");
          expect(more).toHaveLength(0);
          expect(head).toHaveLength(1678);
          expect(error.startsWith(head)).toBe(true);
          expect(tail.length).toBeGreaterThanOrEqual(319);
          expect(error.endsWith(tail)).toBe(true);
          expect(tail.endsWith(`\n\n${status}`)).toBe(true);
          await expect(readLedger(file)).resolves.toStrictEqual({ events: [saved], skipped: 0 });
        });
      }),
    propertyTimeout(5000),
  );

  test(
    "redacts credentials crossing the clipping boundary before storing text",
    async () =>
      reachRun(
        propertySettings(),
        [...clipFields, ...Object.values(clipLengths)],
        async (tc, hit) => {
          const field = tc.draw(sampledFrom(clipFields), "field");
          const boundary = tc.draw(sampledFrom([1999, 2000, 2001] as const), "redacted length");
          const astral = "🌱".repeat(
            tc.draw(integers({ minValue: 0, maxValue: 6 }), "astral count"),
          );
          const tail = "\nZ";
          const label = " key ";
          const replacement = "<secret>";
          const remaining =
            boundary - astral.length - label.length - replacement.length - tail.length;
          const prefix = `${astral}${".".repeat(remaining)}${label}`;
          const synthetic = `sk-SYNTHETIC${"X".repeat(25)}`;
          const clean = `${prefix}${replacement}${tail}`;
          const expected = clipExpected(clean);
          const base = {
            error: signalDraft,
            fingerprint: signalDraft,
            actual: report({ n: 9, session: "report" }),
            reason: open,
          }[field];
          const draft = { ...base, [field]: `${prefix}${synthetic}${tail}` };
          tc.note(`raw token offset=${prefix.length}, redacted code units=${clean.length}`);
          await withLedger(async (file) => {
            const saved = await appendEvent(file, draft, fakeClock());
            expect(saved).toHaveProperty(field, expected);
            await expect(readFile(file, "utf8")).resolves.toBe(
              lines([{ ...saved, [field]: expected }]),
            );
            await expect(readLedger(file)).resolves.toStrictEqual({ events: [saved], skipped: 0 });
          });
          hit(field);
          hit(clipLengths[boundary]);
        },
      ),
    propertyTimeout(5000),
  );

  test(
    "stores the same sanitized summary in the Pi note and the ledger",
    async () =>
      reachRun(propertySettings(), [], async (tc) => {
        const number = tc.draw(integers({ minValue: 1, maxValue: 99 }), "synthetic label");
        const summary = `Report ${number}: password=FAKE${number}!`;
        const expected = `Report ${number}: password=<secret>`;
        await withLedger(async (file, root) => {
          const packagesDir = join(root, "packages");
          const pi = fakePi(packagesDir, root);
          registerFeedback(pi.pi, {
            ledger: file,
            packagesDir,
            ownPackages: ["pi-claude"],
            agentDir: root,
            home: root,
            piVersion: "test",
            clock: fakeClock(),
          });
          const result = await pi.call({
            kind: "workaround",
            area: "pi-claude",
            component: "pi-claude",
            summary,
            expected: "Success",
            actual: "Failure",
            impact: "slowed",
          });
          expect(result.details.status).toBe("recorded");
          expect(pi.notes).toMatchObject([
            { customType: FEEDBACK_NOTE_TYPE, data: { summary: expected } },
          ]);
          const { events } = await readLedger(file);
          expect(events).toMatchObject([{ summary: expected }]);
        });
      }),
    propertyTimeout(5000),
  );
});
