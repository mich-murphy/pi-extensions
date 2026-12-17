import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runCli } from "../commands.ts";
import { compactLedger } from "../compact.ts";
import { registerFeedback } from "../feedback.ts";
import { groupId, signalFingerprint } from "../fingerprint.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups, listReports } from "../queue.ts";
import { fakeClock, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_NOTE_TYPE, FEEDBACK_TOOL } from "./names.ts";

const PACKAGES = "/repo/packages";
const MISSING = "ENOENT: no such file or directory, open 'missing.txt'";
const READ_GROUP = groupId("unattributed", signalFingerprint("read", MISSING));

describe("/feedback <reason>", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  async function events() {
    const read = await readLedger(ledger);

    return read.events;
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-user-"));
    ledger = ledgerPath(root);
    pi = fakePi(PACKAGES);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: ["pi-claude", "pi-feedback"],
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.10.0",
      clock: fakeClock(),
    });
    pi.start("startup");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("records the reason with every failure of the run, whatever the tool, and says which groups it joined", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "read-1");
    await pi.end("bash", true, "Command timed out after 10 seconds", "bash-1");
    await pi.end("read", false, "contents", "read-2");
    await pi.command("  the read kept failing  ");

    const saved = await events();
    expect(saved[2]).toStrictEqual({
      type: "user",
      id: saved[2]?.id,
      at: saved[2]?.at,
      session: "session-a",
      parentOrSelf: "session-a",
      owner: "unattributed",
      fingerprint: "user/the read kept failing",
      reason: "the read kept failing",
      piVersion: "1.10.0",
      model: "claude/claude-opus-5-5",
      toolCallIds: ["read-1", "bash-1"],
    });
    const bashGroup = groupId(
      "unattributed",
      signalFingerprint("bash", "Command timed out after 10 seconds"),
    );
    const groups = [READ_GROUP, bashGroup].toSorted();
    expect(pi.notifications.at(-1)).toStrictEqual({
      message: `Feedback recorded in groups ${groups.join(", ")}, with the failed tool calls of this run.`,
      level: "info",
    });
    expect(pi.notes.at(-1)).toStrictEqual({
      customType: FEEDBACK_NOTE_TYPE,
      data: { group: groups[0], owner: "unattributed", summary: "the read kept failing" },
    });
  });

  test("keeps the last run's failures after agent_end and drops them at the next before_agent_start", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "read-1");
    await pi.runEnd();
    await pi.command("that run went wrong");
    pi.runStart();
    await pi.command("this one too");

    const saved = await events();
    const users = saved.filter((event) => event.type === "user");
    expect(users).toMatchObject([{ toolCallIds: ["read-1"] }, { reason: "this one too" }]);
    expect(users[1]).not.toHaveProperty("toolCallIds");
    expect(pi.notifications.at(-1)?.message).toBe(
      `Feedback recorded in group ${groupId("unattributed", "user/this one too")}. No failed tool calls in this run to link it to.`,
    );
  });

  test("links a failure whose signal is still being written when the command runs", async () => {
    pi.runStart();
    const ended = pi.end("read", true, MISSING, "read-1");
    await pi.command("the read just failed");
    await ended;

    const saved = await events();
    expect(saved.filter((event) => event.type === "user")).toMatchObject([
      { toolCallIds: ["read-1"] },
    ]);
  });

  test("links the run's failures even when the next run starts while the report waits its turn", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "read-1");
    const user = pi.command("that run went wrong");
    pi.runStart();
    await user;

    const saved = await events();
    expect(saved.filter((event) => event.type === "user")).toMatchObject([
      { toolCallIds: ["read-1"] },
    ]);
  });

  test("records while recording is off without changing the setting, and on/off still set it", async () => {
    await pi.command("off");
    await pi.command("still broken");
    expect(pi.notifications.at(-1)?.message).toMatch(/ Recording stays off\.$/u);
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);
    await pi.end("read", true, MISSING, "read-1");
    await expect(
      pi.call({
        kind: "workaround",
        area: "pi",
        component: "read",
        summary: "x",
        expected: "y",
        actual: "z",
        impact: "slowed",
      }),
    ).resolves.toMatchObject({ details: { status: "off" } });
    await pi.command(" on ");
    expect(pi.active()).toContain(FEEDBACK_TOOL);
    await pi.command("");
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);

    await expect(events()).resolves.toMatchObject([{ type: "user", reason: "still broken" }]);
  });

  test("redacts the reason and groups repeat complaints by their normalised text", async () => {
    await pi.command("Token=abc123secretvalue broke at line 12");
    await pi.command("token=abc123secretvalue  broke at LINE 40");

    const users = await events();
    expect(users).toMatchObject([
      { type: "user", reason: "Token=<secret> broke at line 12" },
      { type: "user", reason: "token=<secret>  broke at LINE 40" },
    ]);
    expect(deriveGroups(users)).toMatchObject([
      { owner: "unattributed", fingerprint: "user/token=<secret> broke at line <n>", records: 2 },
    ]);
  });

  test("warns and writes nothing the ledger rejects", async () => {
    await mkdir(ledger, { recursive: true });
    await pi.command("cannot be saved");

    expect(pi.notifications.at(-1)).toMatchObject({ level: "warning" });
    expect(pi.notifications.at(-1)?.message).toMatch(/^Could not record the feedback: /u);
    expect(pi.notes).toStrictEqual([]);
  });

  test("still records when the session note can't be added, and says so in the toggle message", async () => {
    pi.failAppends(new Error("disk full"));
    await pi.command("note fails");
    pi.failAppends(undefined);
    await pi.command("off");

    await expect(events()).resolves.toMatchObject([{ type: "user", reason: "note fails" }]);
    expect(pi.notifications.at(-1)?.message).toContain(
      "1 feedback notes could not be added to the session.",
    );
  });

  test("marks the failure's group without adding an occurrence, lists the source, and survives compaction", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "read-1");
    await pi.command("the read kept failing");
    await pi.command("off");
    pi.runStart();
    await pi.command("unlinked complaint");

    const saved = await events();
    const [linked, unlinked] = saved.filter((event) => event.type === "user");
    const groups = deriveGroups(saved);
    expect(groups.find((group) => group.id === READ_GROUP)).toMatchObject({
      records: 1,
      sessions: 1,
      linkedReports: [],
      userReports: [linked?.id],
    });
    expect(groups.find((group) => group.fingerprint.startsWith("user/unl"))).toMatchObject({
      owner: "unattributed",
      records: 1,
      userReports: [unlinked?.id],
      tool: null,
      ready: false,
    });
    expect(listReports(saved)).toMatchObject([
      { type: "user", reason: "unlinked complaint" },
      { type: "user", group: READ_GROUP, linkedGroups: [READ_GROUP] },
    ]);

    const out: Array<string> = [];
    const io = { ledger, out: (text: string) => out.push(text), err: () => undefined };
    await expect(runCli(["reports"], io)).resolves.toBe(0);
    expect(out.join("")).toMatch(/^AT\s+GROUP\s+SOURCE\s+OWNER\s+IMPACT\s+SUMMARY\n/u);
    expect(out.join("")).toMatch(/\suser\s+unattributed\s+-\s+unlinked complaint\n/u);

    await compactLedger(ledger, new Date("2027-06-01T00:00:00.000Z"), true);
    expect(deriveGroups(await events())).toStrictEqual(groups);
  });

  test("keeps an old excluded signal that only a user report links to", async () => {
    const excluded = {
      ...signal({ n: 1, session: "a", tool: "webfetch", error: "Request failed (404)." }),
      toolCallId: "web-1",
    };
    const newer = signal({ n: 2, session: "b", tool: "webfetch", error: "Request failed (404)." });
    const user = {
      type: "user",
      id: "00000000-0000-4000-8000-000000000003",
      at: "2026-11-25T00:00:00.003Z",
      session: "a",
      owner: "unattributed",
      fingerprint: "user/web",
      reason: "web",
      toolCallIds: ["web-1"],
    };
    await mkdir(dirname(ledger), { recursive: true });
    await writeFile(
      ledger,
      [excluded, newer, user].map((row) => `${JSON.stringify(row)}\n`).join(""),
    );

    await compactLedger(ledger, new Date("2027-06-01T00:00:00.000Z"), true);

    await expect(events()).resolves.toMatchObject([
      { id: excluded.id },
      { id: newer.id },
      { id: user.id },
    ]);
  });
});
