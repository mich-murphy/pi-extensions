import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import type { EventDraft } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, signal } from "./events.ts";

const FIELD_LIMIT = 2000;
const REDACTED = "<secret>";

const CLASSIFIER_LEDGER = fileURLToPath(
  new URL("fixtures/classifier-ledger.jsonl", import.meta.url),
);

const draft: EventDraft = {
  type: "signal",
  session: "session-a",
  owner: "pi-claude",
  fingerprint: "read: ENOENT",
  tool: "read",
  error: "ENOENT: no such file",
};

describe("ledger", () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-ledger-"));
    file = ledgerPath(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function readText(text: string) {
    const path = join(root, "text.jsonl");
    writeFileSync(path, text);

    return readLedger(path);
  }

  test("lives under the agent directory", () => {
    expect(ledgerPath("/agent")).toBe("/agent/harness-feedback/ledger.jsonl");
  });

  test("appends one stamped line per event", async () => {
    const clock = fakeClock();
    const first = await appendEvent(file, draft, clock);
    const second = await appendEvent(file, { ...draft, session: "session-b" }, clock);
    await expect(readLedger(file)).resolves.toStrictEqual({
      events: [first, second],
      skipped: 0,
    });
    expect(first.id).not.toBe(second.id);
  });

  test("keeps the ledger private", async () => {
    await appendEvent(file, draft, fakeClock());
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  });

  test("redacts and clips text before writing", async () => {
    const secret = `sk-ant-${"a".repeat(32)}`;

    const event = await appendEvent(
      file,
      { ...draft, error: `${secret} ${"x".repeat(FIELD_LIMIT * 2)}` },
      fakeClock(),
    );

    const written = readFileSync(file, "utf8");
    expect(written).not.toContain(secret);
    expect(written).toContain(REDACTED);
    await expect(readLedger(file)).resolves.toStrictEqual({ events: [event], skipped: 0 });
    expect(event).toHaveProperty(
      "error",
      expect.stringMatching(new RegExp(`^.{${FIELD_LIMIT}}$`, "su")),
    );
  });

  test("rejects an event the schema refuses and writes nothing", async () => {
    await expect(appendEvent(file, { ...draft, owner: "Pi Core" }, fakeClock())).rejects.toThrow(
      TypeError,
    );
    await expect(readLedger(file)).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("reads a missing ledger as empty", async () => {
    await expect(readLedger(join(root, "absent.jsonl"))).resolves.toStrictEqual({
      events: [],
      skipped: 0,
    });
  });

  test("skips lines it cannot read and counts them", async () => {
    const good = signal({ n: 1, session: "s" });

    const text = ["{not json", JSON.stringify(good), "", JSON.stringify({ type: "other" })].join(
      "\n",
    );

    await expect(readText(text)).resolves.toStrictEqual({ events: [good], skipped: 2 });
  });

  test("accepts optional lineage IDs but not paths in the lineage field", async () => {
    const legacy = signal({ n: 1, session: "s" });
    const known = { ...signal({ n: 2, session: "child" }), parentOrSelf: "parent_id" };
    const path = { ...legacy, parentOrSelf: "/private/sessions/session.jsonl" };
    const text = [legacy, known, path].map((event) => JSON.stringify(event)).join("\n");

    await expect(readText(text)).resolves.toStrictEqual({ events: [legacy, known], skipped: 1 });
  });

  test("reads a verdict written with the old path-existed score", async () => {
    const old = {
      type: "verdict",
      id: "00000000-0000-4000-8000-000000000001",
      at: "2026-11-25T00:00:00.000Z",
      fingerprint: "bash: ls",
      model: "typesafe/jev-1.14.0",
      harnessPath: 0.9,
      pathExisted: 0.9,
      outsideService: 0.02,
    };

    await expect(readText(JSON.stringify(old))).resolves.toStrictEqual({
      events: [
        {
          type: "verdict",
          id: old.id,
          at: old.at,
          fingerprint: old.fingerprint,
          model: old.model,
          harnessPath: 0.9,
          outsideService: 0.02,
        },
      ],
      skipped: 0,
    });
  });

  test("reads older classifier events without skipping them, and the queue ignores them", async () => {
    const { events, skipped } = await readLedger(CLASSIFIER_LEDGER);
    expect(skipped).toBe(0);
    expect(events.map((event) => event.type)).toStrictEqual([
      "signal",
      "verdict",
      "signal",
      "signal",
      "same_cause",
      "report",
      "owner",
    ]);
    expect(
      deriveGroups(events).map((group) => [group.owner, group.fingerprint, group.excluded]),
    ).toStrictEqual([
      ["unattributed", "the search tool/tool_error", 0],
      ["pi-claude", "read: other", 0],
      ["pi-claude", "read: ENOENT", 0],
      ["pi-external-web", "webfetch: Request failed (<n> Not Found).", 1],
    ]);
  });

  test("skips JSON lines that are not ledger events", async () => {
    const good = signal({ n: 1, session: "s" });
    const text = ["null", "[1]", '"text"', "{}", JSON.stringify(good)].join("\n");
    await expect(readText(text)).resolves.toStrictEqual({ events: [good], skipped: 4 });
  });

  test("keeps line and paragraph separators inside strings", async () => {
    await appendEvent(file, { ...draft, error: "a b c" }, fakeClock());
    const { events } = await readLedger(file);
    expect(events[0]).toMatchObject({ error: "a b c" });
  });

  test("reports other read failures", async () => {
    writeFileSync(join(root, "dir-marker"), "");
    await expect(readLedger(root)).rejects.toThrow(/EISDIR/u);
  });
});
