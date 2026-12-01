import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import type { CliIo } from "../commands.ts";
import { groupId } from "../fingerprint.ts";
import { appendEvent, ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { fakeClock, report, resolveEvent, signal } from "./events.ts";

const execFileAsync = promisify(execFile);
const CLI = new URL("../cli.ts", import.meta.url).pathname;
const claudeGroup = groupId("pi-claude", "read: ENOENT");

function write(file: string, events: ReadonlyArray<LedgerEvent>): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

describe("pi-feedback commands", () => {
  let root: string;
  let io: CliIo & { stdout: string; stderr: string };

  async function run(...args: Array<string>): Promise<number> {
    io.stdout = "";
    io.stderr = "";

    return runCli(args, io);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-cli-"));
    const state = { stdout: "", stderr: "" };
    io = Object.assign(state, {
      ledger: join(root, "ledger.jsonl"),
      out: (text: string) => {
        state.stdout += text;
      },
      err: (text: string) => {
        state.stderr += text;
      },
    });
    write(io.ledger, [signal({ n: 1, session: "a" }), signal({ n: 2, session: "b" })]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("prints the queue as a table", async () => {
    await expect(run("queue")).resolves.toBe(0);
    expect(io.stdout.split("\n")[0]).toMatch(
      /^READY\s+RANK\s+SESSIONS\s+PARENT\/SELF\s+RECORDS\s+STATUS/u,
    );
    expect(io.stdout).toContain(
      `yes    4     2         ?            2        open    pi-claude  ${claudeGroup}`,
    );
  });

  test("shows a group that passes every Pi core check as pi-core", async () => {
    const fingerprint = "bash: ls: unrecognized option '<path>'";
    const piPath = { evidence: "pi-path", pathExisted: true } as const;
    write(io.ledger, [
      signal({ n: 3, session: "a", owner: "unattributed", fingerprint, ...piPath }),
      signal({ n: 4, session: "b", owner: "unattributed", fingerprint, ...piPath }),
    ]);
    await run("queue");
    expect(io.stdout).toContain(
      `no     4     2         ?            2        open    pi-core    ${groupId("unattributed", fingerprint)}`,
    );
  });

  test("prints the queue as JSON", async () => {
    await run("queue", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: claudeGroup, ready: true, parentOrSelfSessions: null, parentOrSelfRecords: 0 },
    ]);
  });

  test("reads several ledgers together and reports unreadable lines", async () => {
    const other = join(root, "other.jsonl");
    write(other, [{ ...signal({ n: 3, session: "c" }), parentOrSelf: "c" }]);
    appendFileSync(other, "{broken\n");
    await run("queue", "--json", io.ledger, other);
    expect(JSON.parse(io.stdout)).toMatchObject([
      { sessions: 3, parentOrSelfSessions: 1, records: 3 },
    ]);
    expect(io.stderr).toBe("Skipped 1 unreadable ledger lines.\n");
  });

  test("prints a lower bound for mixed lineage and an exact count for complete lineage", async () => {
    const file = join(root, "new.jsonl");
    write(file, [
      { ...signal({ n: 3, session: "child-a" }), parentOrSelf: "parent" },
      { ...signal({ n: 4, session: "child-b" }), parentOrSelf: "parent" },
    ]);

    await expect(run("queue", io.ledger, file)).resolves.toBe(0);
    expect(io.stdout).toMatch(/^yes\s+16\s+4\s+>=1\s+4\s+open/mu);
    await expect(run("queue", file)).resolves.toBe(0);
    expect(io.stdout).toMatch(/^yes\s+4\s+2\s+1\s+2\s+open/mu);
  });

  test("lists only reports, newest first, including reports in resolved groups", async () => {
    const first = report({ n: 3, session: "c" });
    const second = { ...report({ n: 4, session: "d" }), summary: "Newest\nreport" };
    const group = groupId(first.owner, first.fingerprint);
    const copy = join(root, "copy.jsonl");
    write(io.ledger, [first, second, resolveEvent(5, group), signal({ n: 6, session: "e" })]);
    write(copy, [second]);
    appendFileSync(copy, "{broken\n");

    await expect(run("reports", io.ledger, copy)).resolves.toBe(0);
    const lines = io.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("Newest report");
    expect(lines[2]).toContain(first.summary);
    expect(lines[1]).toContain(group);
    expect(io.stderr).toBe("Skipped 1 unreadable ledger lines.\n");
    await expect(run("reports", "--json", io.ledger, copy)).resolves.toBe(0);
    expect(JSON.parse(io.stdout)).toStrictEqual([
      { ...second, group },
      { ...first, group },
    ]);
  });

  test("shows full saved report details in JSON without the original secrets", async () => {
    const secret = `sk-ant-${"a".repeat(32)}`;
    const expected = "x".repeat(1000);
    const draft = {
      ...report({ n: 3, session: "c", impact: "blocked" }),
      expected,
      actual: `First line\n${secret}`,
      workaround: "Used a fallback",
    };
    const saved = await appendEvent(io.ledger, draft, fakeClock(5));

    await expect(run("reports", "--json")).resolves.toBe(0);
    expect(io.stdout).not.toContain(secret);
    expect(JSON.parse(io.stdout)).toStrictEqual([
      { ...saved, group: groupId(draft.owner, draft.fingerprint) },
    ]);
    expect(saved).toMatchObject({
      expected,
      actual: "First line\n<secret>",
      workaround: draft.workaround,
    });
  });

  test("shows an empty reports result when the ledger contains only signals", async () => {
    await expect(run("reports")).resolves.toBe(0);
    expect(io.stdout).toBe("No reports.\n");
    await expect(run("reports", "--json")).resolves.toBe(0);
    expect(JSON.parse(io.stdout)).toStrictEqual([]);
  });

  test("resolves a group, hides it, and shows it with --all", async () => {
    await expect(run("resolve", claudeGroup, "abc1234", "types")).resolves.toBe(0);
    expect(io.stdout).toBe(`Resolved ${claudeGroup} with abc1234 (types).\n`);
    await run("queue");
    expect(io.stdout).toBe("No open groups.\n");
    await run("queue", "--all", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([{ status: "resolved" }]);
  });

  test("reopens a resolved group", async () => {
    await run("resolve", claudeGroup, "abc1234", "lint");
    await expect(run("reopen", claudeGroup, "still", "happens")).resolves.toBe(0);
    const { events } = await readLedger(io.ledger);
    expect(events.at(-1)).toMatchObject({ type: "reopen", reason: "still happens" });
  });

  test.each([
    [["resolve", "0123456789ab", "abc1234", "types"]],
    [["reopen", "0123456789ab", "why"]],
  ])("refuses an unknown group: %j", async (args) => {
    await expect(run(...args)).resolves.toBe(1);
    expect(io.stderr).toContain("No group 0123456789ab");
  });

  test.each([
    [["resolve", claudeGroup, "abc1234"]],
    [["resolve", claudeGroup, "abc1234", "prose"]],
    [["resolve", claudeGroup, "abc1234", "types", "extra"]],
    [["reopen", claudeGroup]],
    [["queue", "--verbose"]],
    [["reports", "--all"]],
    [["unknown"]],
  ])("rejects bad arguments: %j", async (args) => {
    await expect(run(...args)).resolves.toBe(2);
    expect(io.stderr).toContain("Usage:");
  });

  test("rejects a commit the ledger cannot store", async () => {
    await expect(run("resolve", claudeGroup, "not-a-commit", "types")).resolves.toBe(2);
    expect(io.stderr).toBe("Not a valid resolve event for the feedback ledger.\n");
  });

  test.each([[[]], [["help"]], [["--help"]]])("prints usage for %j", async (args) => {
    await expect(run(...args)).resolves.toBe(0);
    expect(io.stdout).toContain("pi-feedback queue");
  });

  test("runs as a script against the agent directory", async () => {
    write(ledgerPath(root), [signal({ n: 1, session: "a" })]);

    const { stdout } = await execFileAsync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", CLI, "queue", "--json"],
      { env: { ...process.env, PI_CODING_AGENT_DIR: root } },
    );

    expect(JSON.parse(stdout)).toMatchObject([{ id: claudeGroup, records: 1 }]);
  });
});
