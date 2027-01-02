import { constants, openSync, closeSync, writeSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { readLedger } from "../ledger.ts";
import type { LedgerEvent } from "../ledger.ts";
import { deriveGroups } from "../queue.ts";
import { customEntries, launchPi } from "./support/pi.native.ts";
import type { Call, NativePi } from "./support/pi.native.ts";
import { sandbox } from "./support/process.native.ts";

const normalTimeout = 20_000;
const feedback = "harness_feedback";
const note = "feedback-report";
const toggle = "pi-feedback-toggle";
const params = {
  kind: "workaround",
  area: "pi-feedback",
  component: "pi-claude",
  summary: "Scratch path changed between turns",
  expected: "One scratch path per session",
  actual: "ENOENT on a path from an earlier turn",
  impact: "slowed",
};
const read = (path: string): Call => ({ name: "read", arguments: { path } });
const report = (summary = params.summary, component = params.component): Call => ({
  name: feedback,
  arguments: { ...params, summary, component },
});
const script = (code: string): Call => ({ name: "codemode", arguments: { code } });
const nested = (call: Call) => `await tools.${call.name}(${JSON.stringify(call.arguments)})`;
const returned = (call: Call) => `return JSON.stringify(${nested(call)});`;
const captureRejection = (call: Call) =>
  `try { ${returned(call)} } catch (error) { return "rejected:" + error.message; }`;
const ends = (events: Array<JsonAgentSessionEvent>) =>
  events.filter((event) => event.type === "tool_execution_end");
const toolEvents = (events: Array<JsonAgentSessionEvent>) =>
  events.filter(
    (event) => event.type === "tool_execution_start" || event.type === "tool_execution_end",
  );
type ToolEnd = ReturnType<typeof ends>[number];
type ToolEvent = ReturnType<typeof toolEvents>[number];
const end = (events: Array<JsonAgentSessionEvent>, tool: string) =>
  required(
    ends(events).find(({ toolName }) => toolName === tool),
    `${tool} end`,
  );
const isPayload = Schema.is(
  Schema.Struct({
    content: Schema.optionalKey(
      Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })),
    ),
    structuredContent: Schema.optionalKey(Schema.Json),
  }),
);

function payload({ result }: ToolEnd) {
  const value: unknown = result;
  if (!isPayload(value)) {
    throw new Error("Invalid Pi tool result payload");
  }
  return value;
}
const text = (event: ToolEnd) =>
  payload(event)
    .content?.flatMap((part) => part.text ?? [])
    .join("\n") ?? "";

function required<T>(value: T | undefined, description: string): T {
  if (value === undefined) {
    throw new Error(`Missing ${description}`);
  }
  return value;
}

function eventShape(event: ToolEvent) {
  return [event.type, event.toolName, event.toolCallId, event.parentToolCallId];
}

function startIndex(events: Array<ToolEvent>, name: string) {
  return events.findIndex(
    ({ type, toolName }) => type === "tool_execution_start" && toolName === name,
  );
}

const isNote = Schema.is(Schema.Struct({ summary: Schema.String }));

function noteSummary({ data }: { data?: Schema.Json }): string {
  if (!isNote(data)) {
    throw new Error("Missing saved note summary");
  }
  return data.summary;
}

function pair(name: string, id: string, parent?: string) {
  return [
    ["tool_execution_start", name, id, parent],
    ["tool_execution_end", name, id, parent],
  ];
}

function statuses(events: Array<JsonAgentSessionEvent>) {
  return ends(events)
    .filter(({ toolName }) => toolName === feedback)
    .map((event) => payload(event).structuredContent);
}

const groupId: unknown = expect.stringMatching(/^[a-f0-9]{12}$/u);
const recorded = {
  status: "recorded",
  owner: "pi-feedback",
  group: groupId,
};

const isBashReport = Schema.is(Schema.Struct({ bash: Schema.Json, result: Schema.Json }));

function reportedByScript(decoded: unknown) {
  if (!isBashReport(decoded)) {
    throw new Error("Missing decoded Bash and report results");
  }
  return decoded.result;
}

function closeGate(reader: number, writer: number | undefined) {
  try {
    if (writer !== undefined) {
      try {
        writeSync(writer, "go\n");
      } finally {
        closeSync(writer);
      }
    }
  } finally {
    closeSync(reader);
  }
}

function releaseOnRead(fifo: number) {
  return (event: JsonAgentSessionEvent) => {
    if (event.type === "tool_execution_end" && event.toolName === "read") {
      writeSync(fifo, "go\n");
    }
  };
}

async function latest(pi: NativePi) {
  const snapshots = await pi.snapshots();
  return required(snapshots.at(-1), "latest provider snapshot");
}

async function ledgerEvents(ledger: string) {
  const { events } = await readLedger(ledger);
  return events;
}

const isAssistantEnd = (event: JsonAgentSessionEvent) =>
  event.type === "message_end" && event.message.role === "assistant";
const actionable = ({ ready, piCore }: { ready: boolean; piCore: boolean }) => ready || piCore;
const hasCalls = (event: LedgerEvent) => event.type === "calls";
const inSession =
  (id: string) =>
  (event: LedgerEvent): event is Extract<LedgerEvent, { type: "report" }> =>
    event.type === "report" && event.session === id;

describe.skipIf(process.platform === "win32")("feedback in real Pi", () => {
  test(
    "normal RPC dispatch preserves batch attribution, nested results, validation and session identity across restart",
    async () => {
      const box = await sandbox();
      const shared = await box.directory("ledger");
      const ledger = join(shared, "ledger.jsonl");
      const pi = await launchPi(box, "original", "on", shared);
      await expect(pi.state()).resolves.toMatchObject({
        model: { provider: "feedback-test", id: "scripted" },
      });
      const dispatchSession = await pi.identity();

      const target = join(await box.directory("scratch/batch"), "a.png");
      const gate = join(box.root, "allow-bash");
      const makeFifo = await box.run("fifo", "mkfifo", [gate]);
      await expect(makeFifo.result()).resolves.toStrictEqual({
        exit: [0, null],
        stdout: "",
        stderr: "",
      });
      const gateReader = openSync(gate, constants.O_RDONLY | constants.O_NONBLOCK);
      let fifo: number | undefined;
      let batch: Array<JsonAgentSessionEvent>;
      try {
        fifo = openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK);
        batch = await pi.turn(
          "Run the concurrent writer and missing reader",
          [
            [
              {
                name: "bash",
                arguments: {
                  command: `read -r go < "${gate}" && printf created > "${target}"`,
                  timeout: (normalTimeout - 4000) / 1000,
                },
              },
              read(target),
            ],
          ],
          { observe: releaseOnRead(fifo), settleWithin: normalTimeout - 2000 },
        );
      } finally {
        closeGate(gateReader, fifo);
      }
      const finishedWriter = end(batch, "bash");
      expect(finishedWriter.isError, `Batch writer failed: ${text(finishedWriter)}`).toBe(false);
      const completedRead = end(batch, "read");
      const batchTools = toolEvents(batch);
      const batchShapes = batchTools.map((event) => eventShape(event));
      const writer = pair("bash", "call-0-0");
      const reader = pair("read", "call-0-1");
      expect(batchShapes).toHaveLength(4);
      expect(batchShapes).toStrictEqual(expect.arrayContaining([...writer, ...reader]));
      expect(batchTools.indexOf(completedRead)).toBeGreaterThan(startIndex(batchTools, "bash"));
      expect(batchTools.indexOf(completedRead)).toBeGreaterThan(startIndex(batchTools, "read"));
      expect(batchTools.indexOf(completedRead)).toBeLessThan(batchTools.indexOf(finishedWriter));
      const batchCallMessage = batch.find((event) => isAssistantEnd(event));
      expect(batchCallMessage).toMatchObject({
        message: {
          content: [
            { type: "toolCall", name: "bash", id: "call-0-0" },
            { type: "toolCall", name: "read", id: "call-0-1", arguments: { path: target } },
          ],
        },
      });
      expect(batch.indexOf(required(batchCallMessage, "assistant batch"))).toBeLessThan(
        batch.indexOf(completedRead),
      );
      expect(completedRead.isError).toBe(true);
      expect(text(completedRead)).toContain(target);
      expect(text(completedRead)).toContain("ENOENT");
      await expect(readFile(target, "utf8")).resolves.toBe("created");
      const registry = await pi.registry();
      expect(registry[0]?.find(({ name }) => name === "read")).toMatchObject({
        name: "read",
        sourceInfo: { source: "builtin" },
      });

      const missing = join(pi.agentDir, "sessions", "missing.jsonl");
      const direct = await pi.turn("Report directly, then read a separate missing Pi path", [
        [report()],
        [read(missing)],
      ]);
      expect(statuses(direct)).toStrictEqual([recorded]);
      const dispatched = await readLedger(ledger);
      expect(dispatched.skipped).toBe(0);
      const signals = dispatched.events.filter(({ type }) => type === "signal");
      expect(signals).toMatchObject([
        { tool: "read", toolCallId: "call-0-1", owner: "unattributed", cause: "parallel-batch" },
        {
          tool: "read",
          toolCallId: end(direct, "read").toolCallId,
          owner: "unattributed",
          evidence: "pi-path",
          pathExisted: false,
        },
      ]);
      expect(dispatched.events.filter(({ type }) => type === "report")).toMatchObject([
        { ...params, owner: "pi-feedback", session: dispatchSession.id },
      ]);
      expect(deriveGroups(dispatched.events).filter((group) => actionable(group))).toStrictEqual(
        [],
      );
      expect(deriveGroups(signals)).toMatchObject([
        {
          owner: "unattributed",
          records: 1,
          excluded: 1,
          sessions: 1,
          ready: false,
          piCore: false,
        },
      ]);
      await expect(customEntries(dispatchSession.file, note)).resolves.toMatchObject([
        { data: { summary: params.summary } },
      ]);
      await expect(pi.command("/feedback off")).resolves.toBe("handled");
      const offBytes = await readFile(ledger);
      const off = await pi.turn("Read while report recording is off", [[read(missing)]]);
      expect(end(off, "read").isError).toBe(true);
      await expect(readFile(ledger)).resolves.toStrictEqual(offBytes);
      await expect(pi.command("/feedback on")).resolves.toBe("handled");

      const priorToScripts = await ledgerEvents(ledger);
      const nestedReport = report("Caught a read failure", "pi-feedback");
      const scripts = await pi.turn("Catch one missing read and let the next escape", [
        [script(`try { ${nested(read(missing))}; } catch {} ${returned(nestedReport)}`)],
        [script(`${nested(read(missing))};`)],
      ]);
      const sequence = toolEvents(scripts);
      const [first, caughtRead, , record] = sequence;
      const second = sequence[6];
      const uncaughtRead = sequence[7];
      const p1 = required(first, "first script").toolCallId;
      const p2 = required(second, "second script").toolCallId;
      expect(p1).not.toBe(p2);
      expect(sequence.map((event) => eventShape(event))).toStrictEqual([
        ["tool_execution_start", "codemode", p1, undefined],
        ...pair("read", required(caughtRead, "caught read").toolCallId, p1),
        ...pair(feedback, required(record, "nested report").toolCallId, p1),
        ["tool_execution_end", "codemode", p1, undefined],
        ["tool_execution_start", "codemode", p2, undefined],
        ...pair("read", required(uncaughtRead, "uncaught read").toolCallId, p2),
        ["tool_execution_end", "codemode", p2, undefined],
      ]);
      const parents = ends(scripts).filter(({ toolName }) => toolName === "codemode");
      expect(parents.map(({ isError }) => isError)).toStrictEqual([false, true]);
      expect(text(required(parents[0], "successful parent"))).toContain(
        JSON.stringify(statuses(scripts)[0]),
      );
      expect(statuses(scripts)).toStrictEqual([recorded]);
      expect(text(required(parents[1], "failed parent"))).toContain(
        `Script error:\nError: ${text(end(scripts, "read"))}`,
      );
      const afterScripts = await ledgerEvents(ledger);
      const scriptRows = afterScripts
        .slice(priorToScripts.length)
        .filter(({ type }) => type !== "calls");
      expect(scriptRows).toMatchObject([
        { type: "signal", tool: "read", toolCallId: caughtRead?.toolCallId },
        { type: "report", component: "pi-feedback", owner: "pi-feedback" },
        { type: "signal", tool: "read", toolCallId: uncaughtRead?.toolCallId },
      ]);

      await expect(pi.fresh()).resolves.toStrictEqual({ cancelled: false });
      const validation = await pi.identity();
      const priorToValidation = await ledgerEvents(ledger);
      const maximum = "s".repeat(200);
      const bad = report(`${maximum}x`, "pi-feedback");
      const rejected = await pi.turn("Validate direct and nested calls", [
        [bad, script(captureRejection(bad))],
      ]);
      const validationEnds = ends(rejected);
      const codemodeEnd = end(rejected, "codemode");
      const directEnd = required(
        validationEnds.find(({ toolCallId }) => toolCallId === "call-0-0"),
        "direct validation result",
      );
      const nestedEnd = required(
        validationEnds.find(({ parentToolCallId }) => parentToolCallId === "call-0-1"),
        "nested validation result",
      );
      expect(validationEnds).toHaveLength(3);
      expect(directEnd).toMatchObject({ toolName: feedback, isError: true });
      expect(directEnd.parentToolCallId).toBeUndefined();
      expect(nestedEnd).toMatchObject({
        toolName: feedback,
        isError: true,
        parentToolCallId: codemodeEnd.toolCallId,
      });
      expect(codemodeEnd).toMatchObject({ toolCallId: "call-0-1", isError: false });
      expect(codemodeEnd.parentToolCallId).toBeUndefined();
      expect(validationEnds.indexOf(nestedEnd)).toBeLessThan(validationEnds.indexOf(codemodeEnd));
      expect(text(directEnd)).toContain("summary");
      expect(text(nestedEnd)).toContain("summary");
      expect(text(codemodeEnd)).toContain("rejected:");
      await expect(customEntries(validation.file, note)).resolves.toStrictEqual([]);
      const afterRejections = await ledgerEvents(ledger);
      const rejectedRows = afterRejections.slice(priorToValidation.length);
      expect(rejectedRows).toMatchObject([{ type: "calls", session: validation.id }]);
      expect(
        rejectedRows.filter((event) => hasCalls(event)).map(({ tools }) => tools),
      ).toStrictEqual([{ codemode: { calls: 1, failures: 0 } }]);
      const valid = report(maximum, "pi-feedback");
      const fault = join(pi.agentDir, "fail-next-append");
      await writeFile(fault, "");
      const unavailable = await pi.turn("Handle a write error as a value", [
        [script(captureRejection(valid))],
      ]);
      expect(end(unavailable, feedback).isError).toBe(true);
      expect(text(end(unavailable, feedback))).toContain("EISDIR");
      expect(statuses(unavailable)).toStrictEqual([{ status: "failed" }]);
      expect(end(unavailable, "codemode").isError).toBe(false);
      expect(text(end(unavailable, "codemode"))).toContain('{"status":"failed"}');
      expect(text(end(unavailable, "codemode"))).not.toContain("rejected:");
      await expect(customEntries(validation.file, note)).resolves.toStrictEqual([]);
      await expect(readFile(fault)).rejects.toMatchObject({ code: "ENOENT" });
      const retry = await pi.turn("Retry exactly the accepted input", [
        [script(captureRejection(valid))],
      ]);
      expect(ends(retry).map(({ isError }) => isError)).toStrictEqual([false, false]);
      expect(statuses(retry)).toStrictEqual([recorded]);
      expect(text(end(retry, "codemode"))).toContain('"status":"recorded"');
      await expect(customEntries(validation.file, note)).resolves.toMatchObject([
        { data: { summary: maximum } },
      ]);
      const validated = await readLedger(ledger);
      expect(validated.skipped).toBe(0);
      expect(
        validated.events.slice(priorToValidation.length).filter(({ type }) => type !== "calls"),
      ).toMatchObject([{ type: "report", summary: maximum, session: validation.id }]);

      await expect(pi.fresh()).resolves.toStrictEqual({ cancelled: false });
      const original = await pi.identity();
      await expect(pi.command("/feedback off")).resolves.toBe("handled");
      await expect(readFile(original.file)).rejects.toMatchObject({ code: "ENOENT" });
      await pi.turn("First turn after disabling feedback");
      const firstOff = await latest(pi);
      expect(firstOff.tools).toContain("read");
      expect(firstOff.tools).not.toContain(feedback);
      await expect(customEntries(original.file, toggle)).resolves.toMatchObject([
        { data: { version: 1, enabled: false, sessionId: original.id } },
      ]);
      await expect(pi.command("/feedback on")).resolves.toBe("handled");
      const five = ["one", "two", "three", "four", "five"];
      expect(
        statuses(
          await pi.turn("File five distinct reports", [five.map((summary) => report(summary))]),
        ),
      ).toStrictEqual([recorded, recorded, recorded, recorded, recorded]);
      const summaries = async (id: string) => {
        const rows = await ledgerEvents(ledger);
        return rows.filter(inSession(id)).map(({ summary }) => summary);
      };
      const firstSummaries = await summaries(original.id);
      const fiveSummaries = ["five", "four", "one", "three", "two"];
      expect(firstSummaries.toSorted()).toStrictEqual(fiveSummaries);
      const firstNotes = await customEntries(original.file, note);
      expect(firstNotes.map((entry) => noteSummary(entry)).toSorted()).toStrictEqual(fiveSummaries);
      await expect(pi.command("/feedback off")).resolves.toBe("handled");
      await expect(pi.finish()).resolves.toStrictEqual([0, null]);

      const resumed = await launchPi(box, "resumed", "on", shared, original.file);
      await expect(resumed.identity()).resolves.toStrictEqual(original);
      await resumed.turn("Probe the restored off setting");
      const restoredOff = await latest(resumed);
      expect(restoredOff.tools).toContain("read");
      expect(restoredOff.tools).not.toContain(feedback);
      await expect(resumed.command("/feedback on")).resolves.toBe("handled");
      const beforeDuplicate = await readFile(ledger);
      expect(
        statuses(await resumed.turn("Repeat the normalized report", [[report(" ONE ")]])),
      ).toStrictEqual([{ status: "duplicate" }]);
      await expect(readFile(ledger)).resolves.toStrictEqual(beforeDuplicate);
      await expect(customEntries(original.file, note)).resolves.toStrictEqual(firstNotes);
      expect(
        statuses(await resumed.turn("File a sixth report after restart", [[report("six")]])),
      ).toStrictEqual([recorded]);
      await expect(summaries(original.id)).resolves.toStrictEqual([...firstSummaries, "six"]);
      const sixNotes = await customEntries(original.file, note);
      expect(sixNotes.slice(0, -1)).toStrictEqual(firstNotes);
      expect(sixNotes.at(-1)).toMatchObject({ data: { summary: "six" } });

      expect(
        statuses(await resumed.turn("Save a private entry", [[report("Private session note")]])),
      ).toStrictEqual([recorded]);
      const notes = await customEntries(original.file, note);
      expect(notes.slice(6)).toMatchObject([{ data: { summary: "Private session note" } }]);
      await resumed.turn("Probe the model transcript after a private entry");
      const snapshot = await latest(resumed);
      expect(snapshot.tools).toContain(feedback);
      expect(JSON.stringify(snapshot.messages)).toContain(
        "Probe the model transcript after a private entry",
      );
      expect(JSON.stringify(snapshot.messages)).not.toMatch(
        /pi-feedback-toggle|feedback-report|Harness feedback filed/u,
      );
      await expect(resumed.fresh()).resolves.toStrictEqual({ cancelled: false });
      const fresh = await resumed.identity();
      expect(fresh.id).not.toBe(original.id);
      expect(fresh.file).not.toBe(original.file);
      expect(
        statuses(
          await resumed.turn("File the same report in a genuinely new session", [[report("six")]]),
        ),
      ).toStrictEqual([recorded]);
      await expect(summaries(fresh.id)).resolves.toStrictEqual(["six"]);
      await expect(customEntries(fresh.file, note)).resolves.toMatchObject([
        { data: { summary: "six" } },
      ]);
      await expect(resumed.finish()).resolves.toStrictEqual([0, null]);
    },
    normalTimeout,
  );

  test("a direct call to a script-only tool is recorded without charging the tool's package", async () => {
    const box = await sandbox();
    const shared = await box.directory("ledger");
    const pi = await launchPi(box, "unrouted", "on", shared);
    const events = await pi.turn("Call a script-only tool directly", [
      [{ name: "feedback_fixture_script_only", arguments: {} }],
    ]);
    const refused = end(events, "feedback_fixture_script_only");
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("is not available as a direct tool call");
    const recordedEvents = await ledgerEvents(join(shared, "ledger.jsonl"));
    expect(recordedEvents.filter(({ type }) => type === "signal")).toMatchObject([
      { tool: "feedback_fixture_script_only", owner: "unattributed" },
    ]);
    await expect(pi.finish()).resolves.toStrictEqual([0, null]);
  });

  test("only mode decodes tool results and toggles the provider catalog without saving a command-only session", async () => {
    const box = await sandbox();
    const shared = await box.directory("ledger");
    const pi = await launchPi(box, "only", "only", shared);
    const scripts = await pi.turn("Compare structured Bash and schema-less failures", [
      [
        script(
          `const bash = await tools.Bash({ command: "exit 1" }); const result = ${nested(report("Only-mode report", "pi-feedback"))}; return JSON.stringify({ bash, result });`,
        ),
      ],
      [script("await tools.feedback_fixture_fail({});")],
    ]);
    const parents = ends(scripts).filter(({ toolName }) => toolName === "codemode");
    expect(parents.map(({ isError }) => isError)).toStrictEqual([false, true]);
    expect(end(scripts, "bash")).toMatchObject({
      isError: true,
      parentToolCallId: parents[0]?.toolCallId,
    });
    expect(text(required(parents[1], "failed only-mode parent"))).toContain(
      "Script error:\nError: Synthetic extension failure",
    );
    const body = text(required(parents[0], "successful only-mode parent"));
    const decoded: unknown = JSON.parse(body.slice(body.indexOf("{")));
    expect(decoded).toMatchObject({ bash: { exit_code: 1 }, result: recorded });
    const catalog = await pi.registry();
    const schema = catalog[0]?.find(({ name }) => name === feedback)?.outputSchema;
    expect(
      Value.Check(required(schema, "advertised feedback output schema"), reportedByScript(decoded)),
    ).toBe(true);
    const { events, skipped } = await readLedger(join(shared, "ledger.jsonl"));
    expect(skipped).toBe(0);
    expect(events.filter(({ type }) => type === "signal")).toMatchObject([
      { tool: "bash", owner: "unattributed" },
      { tool: "feedback_fixture_fail", owner: "pi-feedback" },
    ]);
    expect(events.filter(({ type }) => type === "report")).toMatchObject([
      { component: "pi-feedback", owner: "pi-feedback" },
    ]);

    const beforeToggle = await pi.snapshots();
    const initially = required(beforeToggle[0], "initial only-mode snapshot");
    await expect(pi.command("/feedback off")).resolves.toBe("handled");
    await pi.turn("Probe only mode without feedback");
    const disabled = await latest(pi);
    await expect(pi.command("/feedback on")).resolves.toBe("handled");
    await pi.turn("Probe only mode with feedback restored");
    const enabled = await latest(pi);
    const usage =
      "Call harness_feedback when a Pi tool, extension, skill or instruction gets in your way, even if you found a workaround, then carry on with the task.";
    const exclusion =
      "Do not use harness_feedback for bugs in the user's project or failures of outside services.";
    for (const { messages, tools } of [initially, disabled, enabled]) {
      expect(tools).toContain("codemode");
      expect(tools).not.toContain("bash");
      expect(tools).not.toContain(feedback);
      expect(getCurrentSystemMessage(messages)?.sections?.codemode).toStrictEqual(
        expect.any(String),
      );
    }
    for (const { messages } of [initially, enabled]) {
      const section = getCurrentSystemMessage(messages)?.sections?.codemode;
      expect(section).toContain(feedback);
      expect(section).toContain(usage);
      expect(section).toContain(exclusion);
    }
    const offSection = getCurrentSystemMessage(disabled.messages)?.sections?.codemode;
    expect(offSection).not.toContain(feedback);
    expect(offSection).not.toContain(usage);
    expect(offSection).not.toContain(exclusion);

    const before = await pi.snapshots();
    await expect(pi.fresh()).resolves.toStrictEqual({ cancelled: false });
    const commandOnly = await pi.identity();
    await expect(pi.command("/feedback off")).resolves.toBe("handled");
    await expect(pi.finish()).resolves.toStrictEqual([0, null]);
    await expect(readFile(commandOnly.file)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(pi.snapshots()).resolves.toStrictEqual(before);
  }, 15_000);
});
