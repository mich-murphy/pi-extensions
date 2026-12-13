import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { parseLedger, readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { signal } from "./events.ts";

const CLASSIFIER_LEDGER = fileURLToPath(
  new URL("fixtures/classifier-ledger.jsonl", import.meta.url),
);

describe("ledger", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-ledger-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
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
});
