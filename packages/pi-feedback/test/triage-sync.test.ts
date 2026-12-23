import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const OTHER_GROUP = groupId("pi-claude", "bash: EACCES");
const PR = "https://github.com/example/repo/pull/7";
const MERGE = "0123456789abcdef0123456789abcdef01234567";
const SECOND_MERGE = "fedcba9876543210fedcba9876543210fedcba98";
const MERGED_VIEW = JSON.stringify({ state: "MERGED", mergeCommit: { oid: MERGE } });

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
cat "$FAKE_GH_VIEW"
exit "\${FAKE_GH_EXIT:-0}"
`;

function opened(at: string, n = 3): Triage {
  return {
    type: "triage",
    id: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
    at,
    group: GROUP,
    verdict: { decision: "fix", layer: "test", summary: "cover it", files: ["a.ts"] },
    promptVersion: "0123456789abcdef",
    ledgerDigest: "a".repeat(64),
    model: "claude/claude-opus",
    outcome: "pr-opened",
    extensions: [],
    trace: "/trace",
    pr: PR,
  };
}

function settled(result: PromiseSettledResult<number>): string {
  if (result.status === "fulfilled") {
    return String(result.value);
  }

  return result.reason instanceof Error ? result.reason.message : String(result.reason);
}

describe("triage sync", () => {
  let root: string;
  let ledger: string;
  let env: NodeJS.ProcessEnv;
  let view: string;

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
    view = join(root, "gh-view.json");
    await writeFile(view, MERGED_VIEW);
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

  test("does not resolve a merge after losing the lock during lookup", async () => {
    await write([opened("2026-11-25T00:00:00.003Z")]);
    await writeFile(
      join(root, "bin", "gh"),
      '#!/bin/sh\nrm agent/harness-feedback/triage.lock && cat "$FAKE_GH_VIEW"\n',
    );

    await expect(sync()).rejects.toThrow(/no longer owns/u);
    await expect(resolves()).resolves.toStrictEqual([]);
  });

  test("a second sync while one runs in the same process is refused, and one resolve is written", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      opened("2026-11-25T00:00:00.003Z"),
    ]);

    const results = await Promise.allSettled([sync(), sync()]);
    const outcomes = results.map((result) => settled(result));
    const busy = new RegExp(
      `^Another triage command is running: pi-feedback triage sync, pid ${String(process.pid)}, started `,
      "u",
    );

    expect(outcomes).toContain("1");
    expect(outcomes.filter((outcome) => busy.test(outcome))).toHaveLength(1);
    await expect(resolves()).resolves.toMatchObject([
      { group: GROUP, commit: MERGE, layer: "test" },
    ]);
  });

  test.each([
    ["this group", 0, GROUP],
    ["another group", 1, OTHER_GROUP],
  ])(
    "an earlier resolve naming the merge commit for %s adds %d resolves",
    async (_name, added, group) => {
      await write([
        signal({ n: 1, session: "a" }),
        signal({ n: 2, session: "b" }),
        {
          type: "resolve",
          id: "00000000-0000-4000-8000-000000000004",
          at: "2026-11-25T00:00:00.004Z",
          group,
          commit: MERGE,
          layer: "test",
        },
        opened("2999-01-01T00:00:00.000Z"),
      ]);

      await expect(sync()).resolves.toBe(added);
      await expect(resolves()).resolves.toHaveLength(1 + added);
    },
  );

  test("leaves a group alone, without asking GitHub, when it was dismissed after its pull request opened", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      opened("2026-11-25T00:00:00.003Z"),
      {
        type: "dismiss",
        id: "00000000-0000-4000-8000-000000000004",
        at: "2026-11-25T00:00:00.004Z",
        group: GROUP,
        reason: "not a bug",
      },
      signal({ n: 5, session: "c" }),
    ]);

    await expect(sync()).resolves.toBe(0);
    await expect(resolves()).resolves.toStrictEqual([]);
    await expect(readFile(join(root, "gh.log"), "utf8")).rejects.toThrow("ENOENT");
  });

  test("leaves a group alone when it is dismissed while GitHub is asked", async () => {
    const dismissed = {
      type: "dismiss",
      id: "00000000-0000-4000-8000-000000000004",
      at: "2026-11-25T00:00:00.004Z",
      group: GROUP,
      reason: "not a bug",
    };
    await write([signal({ n: 1, session: "a" }), opened("2026-11-25T00:00:00.003Z")]);
    await writeFile(join(root, "row.json"), `${JSON.stringify(dismissed)}\n`);
    await writeFile(
      join(root, "bin", "gh"),
      '#!/bin/sh\ncat row.json >> agent/harness-feedback/ledger.jsonl && cat "$FAKE_GH_VIEW"\n',
    );

    await expect(sync()).resolves.toBe(0);
    const { events } = await readLedger(ledger);
    expect(events.at(-1)).toStrictEqual(dismissed);
    await expect(resolves()).resolves.toStrictEqual([]);
  });

  test("resolves a merge once when the ledger has no record of the group", async () => {
    await write([opened("2026-11-25T00:00:00.003Z")]);

    await expect(sync()).resolves.toBe(1);
    await expect(sync()).resolves.toBe(0);
    await expect(resolves()).resolves.toHaveLength(1);
  });

  test("records both merges when a group had two pull requests open", async () => {
    await write([
      signal({ n: 1, session: "a" }),
      opened("2026-11-25T00:00:00.003Z"),
      { ...opened("2026-11-25T00:00:00.004Z", 4), pr: "https://github.com/example/repo/pull/8" },
    ]);
    const second = JSON.stringify({ state: "MERGED", mergeCommit: { oid: SECOND_MERGE } });
    await writeFile(
      join(root, "bin", "gh"),
      `#!/bin/sh\ncase "$*" in *pull/8*) echo '${second}' ;; *) echo '${MERGED_VIEW}' ;; esac\n`,
    );

    await expect(sync()).resolves.toBe(2);
    await expect(resolves()).resolves.toMatchObject([{ commit: MERGE }, { commit: SECOND_MERGE }]);
  });

  test("a recurrence fixed by a second pull request resolves again with the new merge commit", async () => {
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
      signal({ n: 5, session: "c" }),
      opened("2026-11-25T00:00:00.006Z", 6),
    ]);
    await writeFile(view, JSON.stringify({ state: "MERGED", mergeCommit: { oid: SECOND_MERGE } }));

    await expect(sync()).resolves.toBe(1);
    await expect(resolves()).resolves.toMatchObject([{ commit: MERGE }, { commit: SECOND_MERGE }]);
  });

  test.each([
    [
      "an open pull request with a merge commit",
      JSON.stringify({ state: "OPEN", mergeCommit: { oid: MERGE } }),
      "0",
    ],
    [
      "a closed pull request with a merge commit",
      JSON.stringify({ state: "CLOSED", mergeCommit: { oid: MERGE } }),
      "0",
    ],
    [
      "a merged pull request without a merge commit",
      JSON.stringify({ state: "MERGED", mergeCommit: null }),
      "0",
    ],
    ["gh exiting non-zero with merged JSON", MERGED_VIEW, "1"],
    ["truncated JSON", MERGED_VIEW.slice(0, -5), "0"],
  ])("%s resolves nothing", async (_name, shown, code) => {
    await write([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      opened("2026-11-25T00:00:00.003Z"),
    ]);
    await writeFile(view, shown);
    env = { ...env, FAKE_GH_EXIT: code };

    await expect(sync()).resolves.toBe(0);
    await expect(resolves()).resolves.toStrictEqual([]);
  });
});
