import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams } from "../feedback.ts";
import { groupId, signalFingerprint } from "../fingerprint.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { fakeClock, report, signal } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { faultNextWrites, summedCalls } from "./property-fixture.ts";

const PACKAGES = "/repo/packages";
const MISSING = "ENOENT: no such file or directory, open 'missing.txt'";

function params(
  area: string,
  component: string,
  impact: FeedbackParams["impact"] = "slowed",
): FeedbackParams {
  return {
    kind: "tool_error",
    area,
    component,
    summary: `Trouble with ${component}`,
    expected: "It works",
    actual: "It failed",
    impact,
  };
}

describe("linked reports and call counts", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  async function events() {
    const read = await readLedger(ledger);

    return read.events;
  }

  async function nth(index: number) {
    const saved = await events();

    return saved[index];
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-links-"));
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
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("links a report to the run's failed call of the named tool and counts calls at agent_end", async () => {
    pi.runStart();
    await pi.end("read", false, "contents", "read-0");
    await pi.end("read", true, MISSING, "read-1");
    await pi.call(params("pi", "read", "blocked"));
    await pi.runEnd();

    const saved = await events();
    expect(saved).toMatchObject([
      { type: "signal", tool: "read", toolCallId: "read-1" },
      { type: "report", toolCallIds: ["read-1"] },
      {
        type: "calls",
        session: "session-a",
        model: "claude/claude-opus",
        piVersion: "1.10.0",
        tools: { read: { calls: 2, failures: 1 } },
      },
    ]);

    const groups = deriveGroups(saved);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      id: groupId("unattributed", signalFingerprint("read", MISSING)),
      records: 1,
      blocked: true,
      linkedReports: [saved[1]?.id],
      tool: "read",
      rate: { calls: 2, records: 1, rate: 0.5 },
      rateBeforeResolve: null,
    });
  });

  test("groups peer delivery failures by reason rather than message alias", async () => {
    pi.runStart();
    await pi.end("peers_send", true, "Not delivered. Busy.\nid m-54dc", "one");
    await pi.end("peers_send", true, "Not delivered. Busy.\nid m-abcd", "two");
    await pi.end("peers_send", true, "Not delivered. Offline.\nid m-abcd", "three");
    expect(deriveGroups(await events())).toMatchObject([{ records: 2 }, { records: 1 }]);
  });

  test("links a queued model report to the run that accepted it", async () => {
    pi.runStart();
    await pi.end("read", true, "EACCES /tmp/claude-1/EXAMPLE", "read-old");
    const reported = pi.call(params("pi", "read", "blocked"));
    pi.runStart();

    const [group, ...others] = deriveGroups(await reported.then(async () => events()));
    expect(others).toStrictEqual([]);
    await expect(reported).resolves.toMatchObject({
      structuredContent: { status: "recorded", group: group?.id, owner: "pi-claude" },
    });
    const saved = await nth(1);
    expect(saved).toMatchObject({ type: "report", toolCallIds: ["read-old"] });
  });

  test("does not link a report about AGENTS.md to an unrelated bash failure", async () => {
    pi.runStart();
    await pi.end("bash", true, "Command timed out after 10 seconds", "bash-1");
    await pi.call(params("instructions", "AGENTS.md"));

    const saved = await events();
    expect(saved[1]).toMatchObject({ type: "report", component: "AGENTS.md" });
    expect(saved[1]).not.toHaveProperty("toolCallIds");
    expect(deriveGroups(saved)).toHaveLength(2);
  });

  test("links failures of another tool when the report names their owning extension", async () => {
    pi.runStart();
    await pi.end("pi_claude_sdk_validation_error", true, "Undeclared tool.", "sdk-1");
    await pi.end("bash", true, "Command timed out after 10 seconds", "bash-1");
    await pi.call(params("pi-claude", "pi-claude"));

    await expect(nth(2)).resolves.toMatchObject({ type: "report", toolCallIds: ["sdk-1"] });
  });

  test("does not choose between unrelated failures of the same tool", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "missing");
    await pi.end("read", true, "EACCES", "denied");
    await pi.call(params("pi", "read", "blocked"));
    await expect(nth(2)).resolves.not.toHaveProperty("toolCallIds");
    expect(deriveGroups(await events()).filter((group) => group.blocked)).toMatchObject([
      { tool: null },
    ]);
  });

  test("links a report when only an unrecordable call ID is shared with another group", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "good");
    await pi.end("read", true, MISSING, "not recordable");
    await pi.end("bash", true, "Command timed out after 10 seconds", "not recordable");
    await pi.call(params("pi", "read", "blocked"));

    await expect(nth(3)).resolves.toMatchObject({ type: "report", toolCallIds: ["good"] });
  });

  test("links a report when only a call ID past the link limit is shared with another group", async () => {
    pi.runStart();
    const ids = Array.from({ length: 65 }, (_, index) => `read-${index}`);
    for (const id of ids) {
      await pi.end("read", true, MISSING, id);
    }
    await pi.end("bash", true, "Command timed out after 10 seconds", "read-0");
    await pi.call(params("pi", "read", "blocked"));

    await expect(nth(66)).resolves.toMatchObject({ type: "report", toolCallIds: ids.slice(1) });
  });

  test("leaves a report alone when one of its two failure groups has an unrecordable call ID", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "good");
    await pi.end("read", true, "EACCES", "not recordable");
    await pi.call(params("pi", "read", "blocked"));

    await expect(nth(2)).resolves.not.toHaveProperty("toolCallIds");
  });

  test("leaves a report alone when its failure shares a call ID with another group", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "same");
    await pi.end("bash", true, "Command timed out after 10 seconds", "same");
    const reported = await pi.call(params("pi", "bash", "blocked"));

    await expect(nth(2)).resolves.not.toHaveProperty("toolCallIds");
    const blocked = deriveGroups(await events()).filter((group) => group.blocked);
    expect(blocked).toMatchObject([{ tool: null }]);
    expect(reported).toMatchObject({ structuredContent: { group: blocked[0]?.id } });
  });

  test("a report never links to a failure recorded after it", () => {
    const earlier = { ...report({ n: 1, session: "a" }), toolCallIds: ["call-1"] };
    const later = { ...signal({ n: 2, session: "a", owner: "pi-skills" }), toolCallId: "call-1" };

    expect(deriveGroups([earlier, later]).flatMap((group) => group.linkedReports)).toStrictEqual(
      [],
    );
  });

  test("starts a new run at before_agent_start, so earlier failures stay unlinked", async () => {
    pi.runStart();
    await pi.end("read", true, MISSING, "read-1");
    pi.runStart();
    await pi.call(params("pi", "read"));

    await expect(nth(1)).resolves.not.toHaveProperty("toolCallIds");
  });

  test("counts nested calls like signals and leaves the feedback tool out", async () => {
    pi.runStart();
    pi.nestedStart("cm", "cm/1", "read", { path: "missing.txt" });
    await pi.nestedEnd("cm", "cm/1", "read", true, MISSING);
    await pi.end("codemode", true, `Script failed\nScript error:\n${MISSING}`, "cm");
    await pi.end("harness_feedback", true, "bad arguments", "fb-1");
    await pi.shutdown();

    const saved = await events();
    expect(saved.filter((event) => event.type === "calls")).toMatchObject([
      { tools: { codemode: { calls: 1, failures: 0 }, read: { calls: 1, failures: 1 } } },
    ]);
  });

  test("writes no calls row while recording is off or when nothing was called", async () => {
    await pi.command("off");
    await pi.end("read", true, MISSING, "read-1");
    await pi.runEnd();
    await pi.shutdown();

    await expect(events()).resolves.toStrictEqual([]);
  });

  test.each(["landed", "lost"] as const)(
    "counts each call once when a calls row write reports failure (%s)",
    async (fault) => {
      await pi.end("read", false, "ok", "read-1");
      await pi.end("read", true, MISSING, "read-2");
      const restore = await faultNextWrites(fault, 1);
      try {
        await pi.runEnd();
      } finally {
        restore();
      }
      await pi.end("read", false, "ok", "read-3");
      await pi.shutdown();

      const saved = await events();
      expect(summedCalls(saved)).toStrictEqual(
        new Map([["session-a read", { calls: 3, failures: 1 }]]),
      );
    },
  );

  test("writes each count once across agent_end and session_shutdown", async () => {
    await pi.end("read", false, "ok", "read-1");
    await pi.runEnd();
    await pi.end("read", false, "ok", "read-2");
    await pi.shutdown();
    await pi.shutdown();

    await expect(events()).resolves.toMatchObject([
      { type: "calls", tools: { read: { calls: 1, failures: 0 } } },
      { type: "calls", tools: { read: { calls: 1, failures: 0 } } },
    ]);
    await expect(events()).resolves.toHaveLength(2);
  });
});
