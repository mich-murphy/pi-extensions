import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { appendEvent, ledgerPath, parseLedger, readLedger } from "../ledger.ts";
import type { EventDraft } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, signal } from "./events.ts";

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

  test("lives under the agent directory", () => {
    expect(ledgerPath("/agent")).toBe("/agent/harness-feedback/ledger.jsonl");
  });

  test("keeps the ledger private", async () => {
    await appendEvent(file, draft, fakeClock());
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
  });

  test("accepts optional lineage IDs but not paths in the lineage field", () => {
    const legacy = signal({ n: 1, session: "s" });
    const known = { ...signal({ n: 2, session: "child" }), parentOrSelf: "parent_id" };
    const path = { ...legacy, parentOrSelf: "/private/sessions/session.jsonl" };
    const text = [legacy, known, path].map((event) => JSON.stringify(event)).join("\n");

    expect(parseLedger(text)).toStrictEqual({ events: [legacy, known], skipped: 1 });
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

  test("keeps bash status when the old cutoff bisected an astral character", async () => {
    const status = "Command exited with code 1";
    const error = `${"x".repeat(1998)}🌱\ud800\n\n${status}`;
    await appendEvent(file, { ...draft, tool: "bash", error }, fakeClock());
    const { events } = await readLedger(file);
    expect(events[0]).toMatchObject({
      error: `${"x".repeat(1679)}…${"x".repeat(289)}🌱�\n\n${status}`,
    });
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
