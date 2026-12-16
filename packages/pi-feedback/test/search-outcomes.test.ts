import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";
import { arrays, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { runCli } from "../commands.ts";
import { compactLedger } from "../compact.ts";
import { registerFeedback } from "../feedback.ts";
import { appendEvent, readLedger } from "../ledger.ts";
import { fakePi } from "./fake-pi.ts";

const SEARCH = "search_history";
const CALL_ID = "synthetic-current-call";
const choices = [
  "self",
  "original",
  "older search",
  "same entry other tool",
  "empty",
  "unknown",
  "invalid hit",
  "query error",
] as const;
type Choice = (typeof choices)[number];

async function withFixture(run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "pi-feedback-search-outcomes-"));

  try {
    await run(await setup(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function setup(root: string) {
  const entry = join(root, "pi-search", "index.ts");
  const history = join(root, "pi-search", "history.ts");
  const ledger = join(root, "ledger.jsonl");

  const files = [
    entry,
    history,
    join(root, "pi-search", "search.ts"),
    join(root, "shared", "on-off-command.ts"),
  ];
  await Promise.all(
    files.map(async (file) => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "// synthetic deployment source bytes\n");
    }),
  );

  const manager = SessionManager.inMemory(root);
  const pi = fakePi(root, root, manager);
  pi.withoutUi();
  pi.registerExtensionTool(SEARCH, entry, "history");
  registerFeedback(pi.pi, {
    ledger,
    packagesDir: root,
    ownPackages: ["pi-search", "pi-feedback"],
    agentDir: root,
    home: root,
    piVersion: "1.10.0",
  });
  const begin = async () => {
    pi.start("startup");
    await pi.ready();
  };
  let calls = 0;
  const observe = async (variant: Choice, extra?: Partial<ToolExecutionEndEvent>, timed = true) => {
    const id = `${CALL_ID}-${calls}`;
    calls += 1;
    const current = manager.appendMessage(
      fauxAssistantMessage(fauxToolCall(SEARCH, { query: "synthetic" }, { id })),
    );
    const self = { id: current, source: "tool_call", tool: SEARCH };
    const hits = {
      self: [self],
      original: [{ id: "original", source: "user" }],
      "older search": [{ ...self, id: "older" }],
      "same entry other tool": [{ ...self, tool: "read" }],
      empty: [],
      unknown: [],
      "invalid hit": [{ id: current, source: "tool_call" }],
      "query error": [],
    }[variant];
    const data = { total: hits.length, hits };
    const structuredContent = variant === "query error" ? { ...data, error: "bad query" } : data;
    const event: ToolExecutionEndEvent = {
      type: "tool_execution_end",
      toolName: SEARCH,
      toolCallId: id,
      isError: false,
      result: variant === "unknown" ? {} : { structuredContent },
      ...extra,
    };
    if (timed) {
      event.durationMs = 1;
    }
    await pi.emitEnd(event);
  };
  const cli = async (...args: Array<string>) => {
    let text = "";
    const code = await runCli(["outcomes", ...args], {
      out: (chunk) => {
        text += chunk;
      },
      err: () => undefined,
      ledger,
    });

    return { code, text };
  };

  return {
    begin,
    observe,
    flush: pi.runEnd,
    off: async () => pi.command("off"),
    cli,
    ledger,
    entry,
    history,
  };
}

function expectedReport(observations: ReadonlyArray<Choice>) {
  const included = observations.filter((choice) => choice !== "query error");
  if (included.length === 0) {
    return { status: "unobserved", cohorts: [] };
  }

  const failures = observations.filter((choice) => choice === "self").length;
  const unknown = observations.filter(
    (choice) => choice === "unknown" || choice === "invalid hit",
  ).length;

  return {
    status: "observed",
    cohorts: [
      {
        opportunities: included.length,
        failures,
        successes: included.length - failures - unknown,
        unknown,
        withOtherMaterial: observations.filter(
          (choice) => choice === "original" || choice === "same entry other tool",
        ).length,
        failureRate: unknown > 0 ? null : failures / included.length,
      },
    ],
  };
}

const settings = propertySettings(200);

describe("search outcomes", () => {
  test(
    "a report partitions observed direct searches by actual result, not hit or report count",
    async () => {
      await reachRun(settings, choices, async (tc, hit) => {
        const observations = tc.draw(arrays(sampledFrom(choices)), "direct search outcomes");
        await withFixture(async ({ begin, observe, flush, cli }) => {
          await begin();
          for (const choice of observations) {
            hit(choice);
            await observe(choice);
          }
          await flush();
          const { code, text } = await cli();
          expect(code).toBe(0);
          expect(JSON.parse(text)).toMatchObject(expectedReport(observations));
        });
      });
    },
    propertyTimeout(5000),
  );

  test("writes no outcome for nested, blocked, unrelated or zero-exposure calls", async () => {
    await withFixture(async ({ begin, observe, flush, ledger }) => {
      await begin();
      await observe("self", { parentToolCallId: "parent" });
      await observe("self", {}, false);
      await observe("self", { toolCallId: "different" });
      await flush();
      const { events } = await readLedger(ledger);
      expect(events.some((row) => row.type === "search-outcome")).toBe(false);
    });
  });

  test("turning feedback off discards pending outcomes and stops counting", async () => {
    await withFixture(async ({ begin, observe, flush, off, ledger }) => {
      await begin();
      await observe("self");
      await off();
      await observe("original");
      await flush();
      const { events } = await readLedger(ledger);
      expect(events.some((row) => row.type === "search-outcome")).toBe(false);
    });
  });

  test("does not attribute results without a complete installed tree", async () => {
    await withFixture(async ({ begin, observe, flush, cli, entry, history }) => {
      await rm(history);
      await begin();
      await observe("self");
      await flush();
      await expect(cli("--fingerprint", entry)).resolves.toStrictEqual({ code: 2, text: "" });
      const { text } = await cli();
      expect(JSON.parse(text)).toMatchObject({ status: "unobserved", cohorts: [] });
    });
  });

  test("keeps no attribution when installed bytes change before flush", async () => {
    await withFixture(async ({ begin, observe, flush, cli, history }) => {
      await begin();
      await observe("self");
      await writeFile(history, "// source changed\n");
      await flush();
      const { text } = await cli();
      expect(JSON.parse(text)).toMatchObject({ status: "unobserved", cohorts: [] });
    });
  });

  test("keeps count-only rows through compaction and groups different source bytes separately", async () => {
    await withFixture(async ({ begin, observe, flush, cli, ledger, entry, history }) => {
      const before = await cli("--fingerprint", entry);
      await begin();
      await observe("self");
      await flush();
      await writeFile(history, "// new revision\n");
      const after = await cli("--fingerprint", entry);
      expect(before.code).toBe(0);
      expect(after.code).toBe(0);
      expect(after.text).not.toBe(before.text);
      await begin();
      await observe("original");
      await flush();
      const otherPi = {
        type: "search-outcome",
        build: before.text.trim(),
        piVersion: "1.9.0",
        failures: 0,
        successes: 2,
        unknown: 0,
        withOtherMaterial: 1,
      } as const;
      await appendEvent(ledger, otherPi);
      await compactLedger(ledger, new Date("2100-01-01"), true);
      const { events, skipped } = await readLedger(ledger);
      expect(skipped).toBe(0);
      const outcomes = events.filter((event) => event.type === "search-outcome");
      expect(outcomes).toHaveLength(3);
      expect(outcomes.map(({ id: _id, at: _at, ...row }) => row)).toStrictEqual([
        {
          type: "search-outcome",
          build: before.text.trim(),
          piVersion: "1.10.0",
          failures: 1,
          successes: 0,
          unknown: 0,
          withOtherMaterial: 0,
        },
        {
          type: "search-outcome",
          build: after.text.trim(),
          piVersion: "1.10.0",
          failures: 0,
          successes: 1,
          unknown: 0,
          withOtherMaterial: 1,
        },
        otherPi,
      ]);
      const expected = [
        { build: before.text.trim(), piVersion: "1.10.0", failures: 1, opportunities: 1 },
        { build: after.text.trim(), piVersion: "1.10.0", successes: 1, opportunities: 1 },
        { build: before.text.trim(), piVersion: "1.9.0", successes: 2, opportunities: 2 },
      ].toSorted((a, b) => `${a.build}:${a.piVersion}`.localeCompare(`${b.build}:${b.piVersion}`));
      const { text } = await cli();
      expect(JSON.parse(text)).toMatchObject({ cohorts: expected });
    });
  });
});
