import { execFile, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import type { CliIo } from "../commands.ts";
import { groupId } from "../fingerprint.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import type { LedgerEvent, UserReport } from "../ledger.ts";
import { legacyTriage, report, resolveEvent, signal } from "./events.ts";

const execFileAsync = promisify(execFile);
const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const claudeGroup = groupId("pi-claude", "read: ENOENT");

function write(file: string, events: ReadonlyArray<LedgerEvent>): void {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(""));
}

function child(home: string, agent: string, ...args: Array<string>) {
  const {
    status,
    stdout,
    stderr,
    error,
    signal: termination,
  } = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", CLI, ...args], {
    encoding: "utf8",
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent },
    killSignal: "SIGKILL",
    timeout: 3000,
  });
  expect(error).toBeUndefined();
  expect(termination).toBeNull();

  return { status, stdout, stderr };
}

function expectAppend(file: string, prefix: string, control: Partial<LedgerEvent>): string {
  const bytes = readFileSync(file, "utf8");
  expect(bytes.startsWith(prefix)).toBe(true);
  const addition = bytes.slice(prefix.length).split("\n");
  expect(addition).toHaveLength(2);
  expect(addition[1]).toBe("");
  expect(JSON.parse(addition[0] ?? "")).toMatchObject(control);

  return bytes;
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

  test("queue hides a judged group until a new session reports it", async () => {
    const events = [
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      {
        ...legacyTriage(3, claudeGroup),
        verdict: { decision: "not-ours", belongsTo: "pi-core", reason: "Built in" },
      },
    ];
    const ledger = join(root, "legacy.jsonl");
    const output = async (...args: Array<string>) => {
      writeFileSync(ledger, events.map((event) => JSON.stringify(event)).join("\n"));
      await expect(run("queue", "--json", ...args, ledger)).resolves.toBe(0);
      expect(io.stderr).toBe("");

      return io.stdout;
    };
    await expect(output()).resolves.toBe("[]\n");
    expect(JSON.parse(await output("--all"))).toMatchObject([{ id: claudeGroup, ready: false }]);
    events.push(signal({ n: 4, session: "c" }));
    expect(JSON.parse(await output())).toMatchObject([{ id: claudeGroup, ready: true }]);
  });

  test("prints the queue as a table", async () => {
    write(io.ledger, [signal({ n: 3, session: "a" })]);
    await expect(run("queue")).resolves.toBe(0);
    expect(io.stdout.split("\n")[0]).toMatch(
      /^READY\s+RANK\s+SESSIONS\s+PARENT\/SELF\s+RECORDS\s+STATUS/u,
    );
    expect(io.stdout).toContain(
      `yes    6     2         ?            3        open    pi-claude  repo      ${claudeGroup}`,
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
      `no     4     2         ?            2        open    pi-core    -         ${groupId("unattributed", fingerprint)}`,
    );
  });

  test("keeps unowned and excluded signals in --all without assigning the MCP server blame", async () => {
    const owner = "unattributed";
    const tool = "mcp__device_mcp__wait";
    const fingerprint = `${tool}: invalid input`;
    const mcp = signal({ n: 3, session: "a", owner, tool, fingerprint });
    const excluded = signal({ n: 4, session: "a", cause: "parallel-batch", fingerprint: "batch" });
    const area = "environment";
    const written = { ...report({ n: 5, session: "a", owner }), area };
    write(io.ledger, [mcp, excluded, written]);

    await run("queue", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([{ id: claudeGroup }, { owner, area }]);
    await run("queue");
    expect(io.stdout).toContain(area);
    expect(io.stdout).not.toContain(groupId(owner, fingerprint));
    await run("queue", "--all", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: claudeGroup },
      { owner, area },
      { owner, area: "mcp:device_mcp", fixedIn: null, ready: false },
      { records: 0, excluded: 1 },
    ]);
  });

  test("reports bring an unowned signal into view under the latest area named, even when the failure was excluded", async () => {
    const owner = "unattributed";
    const failure = signal({ n: 3, session: "a", owner, cause: "parallel-batch" });
    const area = "environment";
    const linked = { ...report({ n: 5, session: "a", owner }), area, toolCallIds: ["failed"] };
    const { area: _area, ...unnamed } = { ...linked, ...report({ n: 6, session: "a", owner }) };
    const older = { ...linked, ...report({ n: 4, session: "a", owner }), area: "instructions" };
    write(io.ledger, [{ ...failure, toolCallId: "failed" }, older, linked, unnamed]);
    await run("queue", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: claudeGroup },
      { owner, area, records: 0, linkedReports: [older.id, linked.id, unnamed.id] },
    ]);
  });

  test.each([
    { name: "a newer linked report", linked: [5, 5], alone: [3, 3], area: "pi" },
    { name: "a newer standalone report", linked: [5, 5], alone: [6, 6], area: "instructions" },
    { name: "a newer report with a lower ID", linked: [5, 5], alone: [4, 6], area: "instructions" },
    { name: "a tied linked report's higher ID", linked: [5, 5], alone: [3, 5], area: "pi" },
    {
      name: "a tied standalone report's higher ID",
      linked: [5, 5],
      alone: [6, 5],
      area: "instructions",
    },
  ] as const)("takes the area from $name", async ({ linked, alone, area }) => {
    const file = join(root, "area.jsonl");
    const session = "a";
    const at = (n: number) => signal({ n, session }).at;
    write(file, [
      { ...signal({ n: 1, session }), toolCallId: "failed" },
      {
        ...report({ n: linked[0], session }),
        at: at(linked[1]),
        area: "pi",
        toolCallIds: ["failed"],
      },
      {
        ...report({ n: alone[0], session, fingerprint: "read: ENOENT" }),
        at: at(alone[1]),
        area: "instructions",
      },
    ]);

    await run("queue", "--json", file);

    expect(JSON.parse(io.stdout)).toMatchObject([{ id: claudeGroup, area }]);
  });

  test("counts hidden open groups, and lists a reopened one despite excluded failures", async () => {
    const file = join(root, "unowned.jsonl");
    const owner = "unattributed";
    const group = groupId(owner, "read: ENOENT");
    const excluded = { session: "c", owner, cause: "parallel-batch" } as const;

    write(file, [signal({ n: 3, session: "a", owner })]);
    await run("queue", file);
    expect(io.stdout).toBe(
      "Nothing to review. Open groups hidden: 1. Rerun with --all to list them.\n",
    );

    write(file, [resolveEvent(4, group), signal({ n: 5, ...excluded })]);
    await run("queue", file);
    expect(io.stdout).toBe("No open groups.\n");

    write(file, [signal({ n: 6, session: "b", owner }), signal({ n: 7, ...excluded })]);
    await run("queue", "--json", file);
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: group, status: "reopened", records: 1, excluded: 2 },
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

  test("shows a linked report under its failure's group and keeps the occurrence count", async () => {
    const linked = { ...report({ n: 5, session: "a" }), toolCallIds: ["call-1"] };
    write(io.ledger, [{ ...signal({ n: 4, session: "c" }), toolCallId: "call-1" }]);
    write(io.ledger, [{ ...linked, session: "c" }]);

    await expect(run("reports", "--json")).resolves.toBe(0);
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: linked.id, group: claudeGroup, linkedGroups: [claudeGroup] },
    ]);
    await expect(run("reports")).resolves.toBe(0);
    expect(io.stdout).toContain(claudeGroup);
    await expect(run("queue", "--json")).resolves.toBe(0);
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: claudeGroup, records: 3, linkedReports: [linked.id], rate: { rate: null } },
    ]);
  });

  test("lists each linked group once and uses the lowest group ID in either ledger order", async () => {
    const first = join(root, "first.jsonl");
    const second = join(root, "second.jsonl");
    const denied = "read: EACCES";
    const deniedGroup = groupId("pi-claude", denied);
    const sharedFirst = {
      ...report({ n: 4, session: "a" }),
      toolCallIds: ["shared", "alias", "missing"],
    };
    const { id, at, session } = report({ n: 5, session: "a" });
    const aliasFirst: UserReport = {
      type: "user",
      id,
      at,
      session,
      owner: "unattributed",
      fingerprint: "user/read failed",
      reason: "read failed",
      toolCallIds: ["alias", "shared"],
    };
    write(first, [
      { ...signal({ n: 1, session: "a" }), toolCallId: "shared" },
      { ...signal({ n: 3, session: "a", fingerprint: denied }), toolCallId: "alias" },
      aliasFirst,
    ]);
    write(second, [
      { ...signal({ n: 2, session: "a", fingerprint: denied }), toolCallId: "shared" },
      { ...signal({ n: 6, session: "b", fingerprint: "read: timeout" }), toolCallId: "shared" },
      sharedFirst,
    ]);

    const linkedGroups = [deniedGroup, claudeGroup].toSorted();
    const link = { group: linkedGroups[0], linkedGroups };
    for (const files of [
      [first, second],
      [second, first],
    ]) {
      await expect(run("reports", "--json", ...files)).resolves.toBe(0);
      expect(io.stderr).toBe("");
      expect(JSON.parse(io.stdout)).toStrictEqual([
        { ...aliasFirst, ...link },
        { ...sharedFirst, ...link },
      ]);
    }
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

  test("dismisses a group with a reason, hides it, and reopens it when it recurs", async () => {
    await expect(run("dismiss", claudeGroup, "not", "a", "bug")).resolves.toBe(0);
    expect(io.stdout).toBe(`Dismissed ${claudeGroup}.\n`);
    await run("queue");
    expect(io.stdout).toBe("No open groups.\n");
    await run("queue", "--all", "--json");
    const dismissed: unknown = JSON.parse(io.stdout);
    expect(dismissed).toMatchObject([
      { status: "dismissed", ready: false, rank: 0, dismissal: { reason: "not a bug" } },
    ]);
    expect(dismissed).not.toHaveProperty([0, "resolution"]);

    write(io.ledger, [{ ...signal({ n: 9, session: "later" }), at: "2999-01-01T00:00:00.000Z" }]);
    await run("queue", "--json");
    expect(JSON.parse(io.stdout)).toMatchObject([
      { id: claudeGroup, status: "reopened", records: 1 },
    ]);
  });

  test("reopens a resolved group", async () => {
    await run("resolve", claudeGroup, "abc1234", "lint");
    await expect(run("reopen", claudeGroup, "still", "happens")).resolves.toBe(0);
    const { events } = await readLedger(io.ledger);
    expect(events.at(-1)).toMatchObject({ type: "reopen", reason: "still happens" });
  });

  test.each([
    [["resolve", "0123456789ab", "abc1234", "types"]],
    [["dismiss", "0123456789ab", "why"]],
    [["reopen", "0123456789ab", "why"]],
  ])("refuses an unknown group: %j", async (args) => {
    await expect(run(...args)).resolves.toBe(1);
    expect(io.stderr).toContain("No group 0123456789ab");
  });

  test.each([
    [["resolve", claudeGroup, "abc1234"]],
    [["resolve", claudeGroup, "abc1234", "prose"]],
    [["resolve", claudeGroup, "abc1234", "types", "extra"]],
    [["dismiss", claudeGroup]],
    [["reopen", claudeGroup]],
    [["queue", "--verbose"]],
    [["reports", "--all"]],
    [["compact", "extra"]],
    [["unknown"]],
  ])("rejects bad arguments: %j", async (args) => {
    await expect(run(...args)).resolves.toBe(2);
    expect(io.stderr).toContain("Usage:");
  });

  test("compacts the ledger on request and prints the counts", async () => {
    write(io.ledger, [signal({ n: 1, session: "a" })]);

    await expect(run("compact")).resolves.toBe(0);
    expect(io.stdout).toBe("Kept 2 rows, removed 1, shortened 0.\n");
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
  test("routes explicit ledger views to stdout and unreadable-line diagnostics to stderr", () => {
    const decoy = ledgerPath(root);
    write(decoy, [report({ n: 9, owner: "decoy", session: "decoy" })]);
    const first = join(root, "first ledger.jsonl");
    const second = join(root, "second ledger.jsonl");
    const saved = report({ n: 3, session: "explicit" });
    const group = groupId(saved.owner, saved.fingerprint);
    write(first, [saved, resolveEvent(4, group)]);
    write(second, [saved]);
    appendFileSync(second, "{broken\n");

    const queue = child(root, root, "queue", "--all", "--json", first, second);
    expect(queue).toMatchObject({ status: 0, stderr: "Skipped 1 unreadable ledger lines.\n" });
    expect(JSON.parse(queue.stdout)).toMatchObject([{ id: group, records: 0, status: "resolved" }]);

    const reports = child(root, root, "reports", "--json", first, second);
    expect(reports).toMatchObject({ status: 0, stderr: queue.stderr });
    expect(JSON.parse(reports.stdout)).toStrictEqual([{ ...saved, group }]);
  });

  test("persists exactly one resolve and reopen control for fresh CLI readers", () => {
    const agent = join(root, "selected agent");
    const file = ledgerPath(agent);
    const saved = { ...report({ n: 1, session: "explicit" }), at: "2000-01-01T00:00:00.000Z" };
    const group = groupId(saved.owner, saved.fingerprint);
    write(file, [saved]);
    const original = readFileSync(file, "utf8");
    const other = readFileSync(io.ledger);

    expect(child(root, agent, "resolve", group, "abc1234", "types")).toStrictEqual({
      status: 0,
      stdout: `Resolved ${group} with abc1234 (types).\n`,
      stderr: "",
    });
    const resolved = expectAppend(file, original, {
      type: "resolve",
      group,
      commit: "abc1234",
      layer: "types",
    });
    expect(child(root, agent, "queue", file)).toStrictEqual({
      status: 0,
      stdout: "No open groups.\n",
      stderr: "",
    });
    const all = child(root, agent, "queue", "--all", "--json", file);
    expect(all).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(all.stdout)).toMatchObject([{ id: group, status: "resolved" }]);
    const reports = child(root, agent, "reports", "--json", file);
    expect(reports).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(reports.stdout)).toStrictEqual([{ ...saved, group }]);

    const reason = "still  happens after restart";
    expect(child(root, agent, "reopen", group, reason)).toStrictEqual({
      status: 0,
      stdout: `Reopened ${group}.\n`,
      stderr: "",
    });
    const reopened = expectAppend(file, resolved, { type: "reopen", group, reason });
    const queue = child(root, agent, "queue", "--json", file);
    expect(queue).toMatchObject({ status: 0, stderr: "" });
    expect(JSON.parse(queue.stdout)).toMatchObject([{ id: group, status: "reopened" }]);
    expect(readFileSync(file, "utf8")).toBe(reopened);
    expect(readFileSync(io.ledger)).toStrictEqual(other);
  });

  test("rejects triage and its former subcommands like any unknown command", () => {
    const file = ledgerPath(root);
    write(file, [signal({ n: 1, session: "local" })]);
    const original = readFileSync(file);
    const help = child(root, root, "--help");
    expect(help).toMatchObject({ status: 0, stderr: "" });
    expect(help.stdout).not.toMatch(/triag/iu);
    const unknown = child(root, root, "not-a-command");
    expect(unknown).toStrictEqual({ status: 2, stdout: "", stderr: help.stdout });

    for (const args of [[], ["sync"], ["log"]]) {
      expect(child(root, root, "triage", ...args)).toStrictEqual(unknown);
    }
    expect(readFileSync(file)).toStrictEqual(original);
  });

  test("exits with 0 for help, 1 for an unknown group and 2 for an invalid commit without writing", () => {
    const file = ledgerPath(root);
    write(file, [signal({ n: 1, session: "local" })]);
    const original = readFileSync(file);
    const help = child(root, root, "--help");
    expect(help).toMatchObject({ status: 0, stderr: "" });
    expect(help.stdout).toMatch(/^Usage:\n/u);
    expect(readFileSync(file)).toStrictEqual(original);

    expect(child(root, root, "reopen", "0123456789ab", "still happens")).toStrictEqual({
      status: 1,
      stdout: "",
      stderr: `No group 0123456789ab in ${file}.\n`,
    });
    expect(readFileSync(file)).toStrictEqual(original);

    expect(child(root, root, "resolve", claudeGroup, "not-a-commit", "types")).toStrictEqual({
      status: 2,
      stdout: "",
      stderr: "Not a valid resolve event for the feedback ledger.\n",
    });
    expect(readFileSync(file)).toStrictEqual(original);
  });
});
