import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { groupId } from "../fingerprint.ts";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, Triage } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { syncTriage } from "../triage-sync.ts";
import { signal } from "./events.ts";

const GROUP = groupId("pi-claude", "read: ENOENT");
const PR = "https://github.com/example/repo/pull/7";
const MERGE = "0123456789abcdef0123456789abcdef01234567";

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
cat "$FAKE_GH_VIEW"
`;

function opened(at: string): Triage {
  return {
    type: "triage",
    id: "00000000-0000-4000-9000-000000000003",
    at,
    group: GROUP,
    verdict: { decision: "fix", layer: "test", summary: "cover it", files: ["a.ts"] },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-5.5-opus",
    outcome: "pr-opened",
    extensions: [],
    trace: "/trace",
    pr: PR,
  };
}

describe("triage sync", () => {
  let root: string;
  let ledger: string;
  let env: NodeJS.ProcessEnv;

  const sync = async () => syncTriage({ ledger, cwd: root, env, out: () => undefined });

  const write = async (rows: ReadonlyArray<LedgerEvent>) => {
    await writeFile(ledger, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  };

  const resolves = async () => {
    const { events } = await readLedger(ledger);

    return events.filter((event) => event.type === "resolve");
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pi-feedback-sync-"));
    ledger = ledgerPath(join(root, "agent"));
    const bin = join(root, "bin");
    await mkdir(bin);
    await mkdir(join(root, "agent", "harness-feedback"), { recursive: true });
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    const view = join(root, "gh-view.json");
    await writeFile(view, JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } }));
    env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      FAKE_GH_LOG: join(root, "gh.log"),
      FAKE_GH_VIEW: view,
    };
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("resolves a future-dated pull request row once, so a later recurrence stays reopened", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      opened("2999-01-01T00:00:00.000Z"),
    ]);

    await expect(sync()).resolves.toBe(1);
    await appendEvent(ledger, {
      type: "signal",
      session: "c",
      owner: "pi-claude",
      fingerprint: "read: ENOENT",
      tool: "read",
      error: "ENOENT: no such file",
    });
    await expect(sync()).resolves.toBe(0);
    await expect(sync()).resolves.toBe(0);

    await expect(resolves()).resolves.toMatchObject([
      { group: GROUP, commit: MERGE, layer: "test" },
    ]);
    const { events } = await readLedger(ledger);
    expect(deriveGroups(events)[0]).toMatchObject({ status: "reopened", records: 1 });
  });

  test("two syncs run together write one resolve", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      opened("2026-11-25T00:00:00.003Z"),
    ]);

    const counts = await Promise.all([sync(), sync()]);

    expect(counts.toSorted((a, b) => a - b)).toStrictEqual([0, 1]);
    await expect(resolves()).resolves.toMatchObject([
      { group: GROUP, commit: MERGE, layer: "test" },
    ]);
  });

  test("a resolve already naming the merge commit counts as resolved, whenever it was written", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      {
        type: "resolve",
        id: "00000000-0000-4000-8000-000000000004",
        at: "2026-11-25T00:00:00.004Z",
        group: GROUP,
        commit: MERGE,
        layer: "test",
      },
      opened("2999-01-01T00:00:00.000Z"),
    ]);

    await expect(sync()).resolves.toBe(0);
    await expect(resolves()).resolves.toHaveLength(1);
  });
});
