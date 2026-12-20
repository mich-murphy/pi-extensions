import { readFileSync, readdirSync } from "node:fs";
import type { RpcClient } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { describe, expect, test, vi } from "vitest";
import { readLedger } from "../ledger.ts";
import { FEEDBACK_NOTE_TYPE, FEEDBACK_TOOL } from "./names.ts";
import { reportParams } from "./property-fixture.ts";
import { runPrompt, withRpc } from "./rpc-fixture.ts";

const toggleEntry = "pi-feedback-toggle";
const snapshotLine = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ tools: Schema.Array(Schema.String) })),
);

function reportCall(summary: string) {
  return { name: FEEDBACK_TOOL, arguments: { ...reportParams, area: "pi-feedback", summary } };
}

async function identity(client: RpcClient) {
  const { sessionFile, sessionId } = await client.getState();
  if (sessionFile === undefined || !sessionId) {
    throw new Error("expected a persistent Pi session");
  }
  return { sessionFile, sessionId };
}

function persisted(file: string) {
  return readFileSync(file, "utf8");
}

function expectLatestTools(snapshot: string, feedback: boolean) {
  const { tools } = snapshotLine(persisted(snapshot).trimEnd().split("\n").at(-1) ?? "");
  expect(tools).toContain("read");
  expect(tools.includes(FEEDBACK_TOOL)).toBe(feedback);
}

function countNotes(file: string) {
  return persisted(file)
    .split("\n")
    .filter((line) => line.includes(`"customType":"${FEEDBACK_NOTE_TYPE}"`)).length;
}

async function reportSummaries(ledger: string, session: string) {
  const { events } = await readLedger(ledger);
  return events
    .flatMap((event) =>
      event.type === "report" && event.session === session ? [event.summary] : [],
    )
    .toSorted();
}

async function reportJourney() {
  return withRpc(async (rpc) => {
    const first = ["one", "two", "three", "four", "five"];
    rpc.script([
      first.map((summary) => reportCall(summary)),
      [],
      [reportCall(" ONE ")],
      [],
      [reportCall("six")],
      [],
    ]);
    const original = await rpc.start([], async (client) => {
      const results = await runPrompt(client, "File five distinct reports");
      expect(results).toMatchObject(first.map(() => ({ structured: { status: "recorded" } })));
      return identity(client);
    });
    const before = persisted(rpc.ledger);
    await expect(reportSummaries(rpc.ledger, original.sessionId)).resolves.toStrictEqual(
      first.toSorted(),
    );
    expect(countNotes(original.sessionFile)).toBe(first.length);
    await rpc.start(["--session", original.sessionFile], async (client) => {
      await expect(identity(client)).resolves.toStrictEqual(original);
      const repeat = await runPrompt(client, "Try a normalized duplicate");
      expect(repeat.map(({ structured }) => structured)).toStrictEqual([{ status: "duplicate" }]);
      await vi.waitFor(() => {
        expect(persisted(rpc.ledger)).toBe(before);
      });
      expect(countNotes(original.sessionFile)).toBe(first.length);

      const sixth = await runPrompt(client, "File a sixth distinct report");
      expect(sixth).toMatchObject([{ structured: { status: "recorded" } }]);
      await expect(reportSummaries(rpc.ledger, original.sessionId)).resolves.toStrictEqual(
        [...first, "six"].toSorted(),
      );
      expect(countNotes(original.sessionFile)).toBe(first.length + 1);
    });

    rpc.script([[reportCall("six")], []]);
    await rpc.start([], async (client) => {
      const results = await runPrompt(client, "File a report in a genuinely new session");
      const fresh = await identity(client);
      expect(fresh.sessionId).not.toBe(original.sessionId);
      expect(results).toMatchObject([{ structured: { status: "recorded" } }]);
      const { events: freshLedger } = await readLedger(rpc.ledger);
      expect(freshLedger.at(-1)).toMatchObject({
        type: "report",
        session: fresh.sessionId,
        summary: "six",
      });
      expect(countNotes(fresh.sessionFile)).toBe(1);
    });
  });
}

describe("feedback in persistent Pi RPC sessions", () => {
  test("flushes the pre-message setting only with a turn and keeps entries out of model context", async () => {
    await withRpc(async (rpc) => {
      rpc.script([[], [], [reportCall("Private session note")], [], []]);
      await rpc.start([], async (client) => {
        await expect(client.prompt("/feedback off")).resolves.toBe("handled");
      });
      expect(
        readdirSync(rpc.sessions, { recursive: true, encoding: "utf8" }).filter((path) =>
          path.endsWith(".jsonl"),
        ),
      ).toStrictEqual([]);

      const saved = await rpc.start([], async (client) => {
        await expect(client.prompt("/feedback off")).resolves.toBe("handled");
        await runPrompt(client, "Probe after turning feedback off");
        expectLatestTools(rpc.snapshot, false);
        return identity(client);
      });
      expect(persisted(saved.sessionFile)).toContain(`"customType":"${toggleEntry}"`);
      await rpc.start(["--session", saved.sessionFile], async (client) => {
        await expect(identity(client)).resolves.toStrictEqual(saved);
        await runPrompt(client, "Probe restored tools");
        expectLatestTools(rpc.snapshot, false);
        await expect(client.prompt("/feedback on")).resolves.toBe("handled");
        await expect(runPrompt(client, "File a private note")).resolves.toMatchObject([
          { structured: { status: "recorded" } },
        ]);
        await runPrompt(client, "Probe after the report");
        expectLatestTools(rpc.snapshot, true);
      });
      expect(countNotes(saved.sessionFile)).toBe(1);
      const modelContext = persisted(rpc.snapshot);
      expect(modelContext).toContain("Probe after the report");
      expect(modelContext).not.toContain(toggleEntry);
      expect(modelContext).not.toContain(FEEDBACK_NOTE_TYPE);
      expect(modelContext).not.toContain("Harness feedback filed");
    });
  }, 25_000);

  test(
    "ignores a duplicate and records a sixth distinct report after restarting the same session",
    reportJourney,
    20_000,
  );
});
