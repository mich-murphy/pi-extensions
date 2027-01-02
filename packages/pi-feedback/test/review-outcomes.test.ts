import { appendFileSync } from "node:fs";
import {
  appendFile,
  copyFile,
  mkdir,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import process, { cwd } from "node:process";
import { describe, expect, test } from "vitest";
import { compactLedger } from "../compact.ts";
import { createSearchOutcomes } from "../search-outcomes.ts";
import {
  createHost,
  createLedger,
  createSession,
  ledgerFaults,
  rowAt,
  rowId,
  searchOutcome,
  signal,
} from "./support/index.ts";
import type { FeedbackHost, LedgerFault, TemporaryLedger } from "./support/index.ts";
import { sandbox } from "./support/process.native.ts";

const failOutcomeWrite: NonNullable<LedgerFault["before"]> = ({ args: [bytes] }) => {
  if (Buffer.isBuffer(bytes) && bytes.includes('"type":"search-outcome"')) {
    throw new Error("Could not append the outcome batch.");
  }
};

const FILES = [
  "pi-search/index.ts",
  "pi-search/search.ts",
  "pi-search/history.ts",
  "shared/on-off-command.ts",
  "shared/session-setting.ts",
  "shared/session-toggle.ts",
] as const;
const SYMPTOM = "search_history returns its own tool-call entry";
const SCOPE =
  "Post-hook incidence per completed, unambiguous direct search on the active branch, excluding query errors; not conditional on matching its own arguments";
const PROVENANCE =
  "Verified stable installed source bytes at recording start and flush; not proof of in-memory identity or Git revision";
const UNOBSERVED = {
  symptom: SYMPTOM,
  scope: SCOPE,
  provenance: PROVENANCE,
  status: "unobserved",
  cohorts: [],
};
const NONE = { failures: 0, successes: 0, unknown: 0, withOtherMaterial: 0 };
const SELF = { ...NONE, failures: 1 };
const SUCCESS = { ...NONE, successes: 1 };
const OTHER = { ...SUCCESS, withOtherMaterial: 1 };
const UNKNOWN = { ...NONE, unknown: 1 };
const SEARCH = "search_history";
const BUILD_A = "a".repeat(64);
const BUILD_B = "b".repeat(64);
const FINGERPRINT_FAILURE = {
  code: 2,
  stdout: "",
  stderr: "Could not fingerprint installed pi-search sources.\n",
};

const PRIVATE_QUERY = "synthetic-private-query-71";
const PRIVATE_EXCERPT = "synthetic-private-excerpt-82";
const PRIVATE_HIT_SESSION = "synthetic-private-hit-session-93";
const ORIGIN_SESSION = "synthetic-private-origin-session-04";
const PRIVATE_INPUT = [PRIVATE_QUERY, PRIVATE_EXCERPT, PRIVATE_HIT_SESSION];

type Hit = { id: string; source: string; tool?: string; excerpt?: string; session?: string };
type SearchResult =
  | { structuredContent: { total: number; hits: ReadonlyArray<Hit>; error?: string } }
  | { content: ReadonlyArray<never> };
type Result = (entry: string) => SearchResult;
const hit = (id: string, tool = SEARCH): Hit => ({ id, source: "tool_call", tool });
const result = (hits: ReadonlyArray<Hit>, extra = {}) => ({
  structuredContent: { total: hits.length, hits, ...extra },
});
const self: Result = (entry) => result([hit(entry)]);
const original: Result = () => result([{ id: "original", source: "user" }]);

async function samples(ledger: TemporaryLedger) {
  const root = await realpath(ledger.dir);
  for (const file of FILES) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `export const source = ${JSON.stringify(file)};\n`);
  }
  return { root, entry: join(root, FILES[0]), history: join(root, FILES[2]) };
}

const tool = (entry: string, namespace = "history") => ({
  name: SEARCH,
  namespace: { name: namespace },
  sourceInfo: { path: entry, source: "extension" },
});

async function fingerprint(ledger: TemporaryLedger, entry: string) {
  const identity = await ledger.cli(["outcomes", "--fingerprint", entry]);
  expect(identity).toMatchObject({ code: 0, stderr: "" });
  expect(identity.stdout).toMatch(/^[0-9a-f]{64}\n$/u);
  return identity.stdout.trimEnd();
}

async function observe(
  host: FeedbackHost,
  buildResult: Result,
  id: string,
  isError = false,
  query = "synthetic search",
) {
  const call = { name: SEARCH, id, args: { query } };
  const entry = await host.assistant([call]);
  await host.call(call, { result: buildResult(entry.id), durationMs: 0, isError });
}

async function outcomeRows(ledger: TemporaryLedger) {
  const { events, skipped } = await ledger.read();
  expect(skipped).toBe(0);
  return events.filter((event) => event.type === "search-outcome");
}

function assertNoMarkers(text: string, markers: ReadonlyArray<string>) {
  for (const marker of markers) {
    expect(text).not.toContain(marker);
  }
}

async function assertRawOutcomes(ledger: TemporaryLedger, expected: ReadonlyArray<object>) {
  const raw = await ledger.readRaw();
  assertNoMarkers(raw, PRIVATE_INPUT);
  const rows = raw
    .trimEnd()
    .split("\n")
    .flatMap((line) => {
      const row: unknown = JSON.parse(line);
      return typeof row === "object" &&
        row !== null &&
        "type" in row &&
        row.type === "search-outcome"
        ? [row]
        : [];
    });
  assertNoMarkers(JSON.stringify(rows), [ORIGIN_SESSION]);
  expect(rows).toStrictEqual(expected);
}

async function assertUnobserved(ledger: TemporaryLedger) {
  await expect(outcomeRows(ledger)).resolves.toStrictEqual([]);
  const output = await ledger.cli(["outcomes"]);
  expect(output).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(output.stdout)).toStrictEqual(UNOBSERVED);
}

describe("search outcome recording", () => {
  test("a session restored with recording off leaves no search outcomes or tool counts", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const prior = createHost(ledger, { tools: [tool(entry)] });
    await prior.command("off");
    const host = prior.reopen({ tools: [tool(entry)] });
    await host.start("resume");
    await observe(host, self, "disabled-on-resume");
    await host.shutdown();
    await assertUnobserved(ledger);
    await expect(ledger.read()).resolves.toStrictEqual({ events: [], skipped: 0 });
  });

  test("does not inspect a branch or record a search when the recorder starts off", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger);
    const assistant = await host.assistant([{ id: "disabled", name: SEARCH }]);
    const recorder = createSearchOutcomes(
      { getAllTools: () => [tool(entry)] },
      ledger.file,
      "1.10.0",
      ledger.clock,
    );
    recorder.start(false);
    recorder.observe(
      {
        type: "tool_execution_end",
        toolName: SEARCH,
        toolCallId: "disabled",
        result: self(assistant.id),
        durationMs: 1,
        isError: false,
      },
      () => {
        throw new Error("Recording is off; the branch is private.");
      },
    );
    await recorder.flush();
    await assertUnobserved(ledger);
  });
  test.each([
    { label: "its own Search call", buildResult: self, expected: [SELF] },
    {
      label: "its own Search result rather than its call",
      buildResult: (entry: string) => result([{ id: entry, source: "tool_result", tool: SEARCH }]),
      expected: [SUCCESS],
    },
    {
      label: "more hits than the reported total",
      buildResult: (entry: string) => result([hit(entry), hit("older")], { total: 1 }),
      expected: [UNKNOWN],
    },
    {
      label: "a positive total without any hits",
      buildResult: () => result([], { total: 1 }),
      expected: [UNKNOWN],
    },
    { label: "a user hit", buildResult: original, expected: [OTHER] },
    ...["assistant", "user_bash", "custom", "summary"].map((source) => ({
      label: `a ${source} hit`,
      buildResult: () => result([{ id: "earlier", source }]),
      expected: [OTHER],
    })),
    {
      label: "a page of a larger set of hits",
      buildResult: (entry: string) => result([hit(entry)], { total: 4 }),
      expected: [SELF],
    },
    {
      label: "a tool result without its tool name",
      buildResult: (entry: string) => result([{ id: entry, source: "tool_result" }]),
      expected: [UNKNOWN],
    },
    { label: "an older Search call", buildResult: () => result([hit("old")]), expected: [SUCCESS] },
    {
      label: "its own entry but a different tool",
      buildResult: (entry: string) => result([hit(entry, "read")]),
      expected: [OTHER],
    },
    { label: "an empty result", buildResult: () => result([]), expected: [SUCCESS] },
    {
      label: "missing structured content",
      buildResult: () => ({ content: [] }),
      expected: [UNKNOWN],
    },
    {
      label: "a tool-call hit without a tool",
      buildResult: (entry: string) => result([{ id: entry, source: "tool_call" }]),
      expected: [UNKNOWN],
    },
    {
      label: "a query error",
      buildResult: () => result([], { error: "bad query" }),
      expected: [],
    },
    { label: "a failed completion", buildResult: self, expected: [UNKNOWN], isError: true },
    {
      label: "multiple self and unrelated hits",
      buildResult: (entry: string) =>
        result([
          hit(entry),
          hit(entry),
          hit("old", "read_history"),
          hit("old", "read"),
          { id: "original", source: "user" },
        ]),
      expected: [{ ...SELF, withOtherMaterial: 1 }],
    },
  ])("classifies $label once per completion", async ({ buildResult, expected, isError }) => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const build = await fingerprint(ledger, entry);
    const host = createHost(ledger, { tools: [tool(entry)], hasUI: false });
    await host.start();
    await observe(host, buildResult, "search-1", isError);
    await host.endRun();
    const rows = await outcomeRows(ledger);
    expect(rows.map(({ id: _id, at: _at, ...row }) => row)).toStrictEqual(
      expected.map((counts) => ({ type: "search-outcome", build, piVersion: "1.10.0", ...counts })),
    );
  });

  test("does not expose nested, blocked, unmatched, unrelated, missing, stale, or ambiguous completions", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)], hasUI: false });
    await host.start();
    const success = { isError: false, durationMs: 1 };
    const valid = { name: SEARCH, id: "search" };
    await host.call(valid, { ...success, result: self("missing-assistant") });
    const assistant = await host.assistant([valid]);
    const value = self(assistant.id);
    const outer = { name: "codemode", id: "parent" };
    await host.startCall(outer);
    await host.call({ ...valid, parent: "parent" }, { ...success, result: value });
    await host.endCall(outer, { ...success, result: {} });
    await host.call(valid, { isError: false, result: value });
    await host.call({ ...valid, id: "different" }, { ...success, result: value });
    await host.call({ ...valid, name: "read" }, { ...success, result: value });
    await host.assistant([{ name: "read", id: "latest-assistant-call" }]);
    await host.call(valid, { ...success, result: value });
    const ambiguous = await host.assistant([valid, { ...valid, id: "second-search" }]);
    await host.call(valid, { ...success, result: self(ambiguous.id) });
    await host.endRun();
    await assertUnobserved(ledger);
  });

  test("measures an unambiguous search alongside another tool and ignores later non-assistant entries", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)] });
    await host.start();
    const search = { name: SEARCH, id: "together" };
    const from = await host.assistant([search, { name: "read", id: "same-turn" }]);
    host.session().appendCustom("synthetic", { label: "not a message" });
    await host.message({
      role: "user",
      content: "A later user message",
      timestamp: Date.parse(rowAt(5)),
    });
    await host.call(search, { result: self(from.id), durationMs: 1, isError: false });
    await host.shutdown();
    await expect(outcomeRows(ledger)).resolves.toMatchObject([SELF]);
  });

  test("counts all unconfirmed outcomes after an append failure and permits a later batch", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)] });
    await host.start();
    await observe(host, self, "self");
    await observe(host, original, "original");
    await observe(host, () => ({ content: [] }), "unknown");
    const fault = ledgerFaults(ledger.file, [
      { operation: "write", times: 2, before: failOutcomeWrite },
    ]);
    await host.endRun();
    fault.restore();
    await assertUnobserved(ledger);
    await expect(ledger.read()).resolves.toMatchObject({ events: [{ type: "calls" }], skipped: 0 });
    await host.command("on");
    expect(host.notices.at(-1)?.text).toContain(
      "Could not verify or confirm writing 3 search outcomes.",
    );
    await observe(host, original, "recovered");
    await host.endRun();
    await expect(outcomeRows(ledger)).resolves.toMatchObject([OTHER]);
  });

  test("requires the registered Search tool to belong to history", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry, "other")], hasUI: false });
    await host.start();
    await observe(host, self, "search-1");
    await host.endRun();
    await assertUnobserved(ledger);
  });

  test("does not record exposure when the Search name has two registrations", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger);
    const assistant = await host.assistant([{ id: "search", name: SEARCH }]);
    const recorder = createSearchOutcomes(
      { getAllTools: () => [tool(entry), tool(entry, "other")] },
      ledger.file,
      "1.10.0",
      ledger.clock,
    );
    recorder.start(true);
    recorder.observe(
      {
        type: "tool_execution_end",
        toolName: SEARCH,
        toolCallId: "search",
        result: self(assistant.id),
        durationMs: 1,
        isError: false,
      },
      () => host.session().getBranch(),
    );
    await recorder.flush();
    await assertUnobserved(ledger);
  });

  test("records a search that completes before the installed build is known", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const build = await fingerprint(ledger, entry);
    const host = createHost(ledger);
    const assistant = await host.assistant([{ id: "search", name: SEARCH }]);
    const recorder = createSearchOutcomes(
      { getAllTools: () => [tool(entry)] },
      ledger.file,
      "1.10.0",
      ledger.clock,
    );
    recorder.start(true);
    recorder.observe(
      {
        type: "tool_execution_end",
        toolName: SEARCH,
        toolCallId: "search",
        result: self(assistant.id),
        durationMs: 1,
        isError: false,
      },
      () => host.session().getBranch(),
    );
    await recorder.flush();
    await expect(outcomeRows(ledger)).resolves.toMatchObject([{ build, ...SELF }]);
  });

  test("never credits an early search to source edited after recording started", async () => {
    const ledger = await createLedger();
    const { entry, history } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)], hasUI: false });
    await host.start();
    await host.command("off");
    const call = { name: SEARCH, id: "just-on", args: { query: "synthetic search" } };
    const assistant = await host.assistant([call]);
    const turnedOn = host.command("on");
    appendFileSync(history, "// changed\n");
    await turnedOn;
    await host.call(call, { result: self(assistant.id), durationMs: 0, isError: false });
    await host.endRun();
    await assertUnobserved(ledger);
  });

  test("records a search made straight after feedback is turned back on", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)], hasUI: false });
    await host.start();
    await host.command("off");
    await observe(host, self, "while-off");
    await host.command("on");
    await observe(host, original, "just-on");
    await host.endRun();
    await expect(outcomeRows(ledger)).resolves.toMatchObject([OTHER]);
  });

  test("sums mixed completions in a single batch and reports unknown exposure offline", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const build = await fingerprint(ledger, entry);
    const host = createHost(ledger, { tools: [tool(entry)], hasUI: false });
    await host.start();
    await observe(host, self, "self");
    await observe(host, original, "user");
    await observe(host, () => result([hit("old", "read_history")]), "old-read");
    await observe(host, () => ({ content: [] }), "unknown");
    await observe(host, () => result([], { error: "bad query" }), "error");
    await host.endRun();
    const counts = { failures: 1, successes: 2, unknown: 1, withOtherMaterial: 1 };
    await expect(outcomeRows(ledger)).resolves.toStrictEqual([
      searchOutcome(2, { build, at: rowAt(1), ...counts }),
    ]);
    const output = await ledger.cli(["outcomes"]);
    expect(output).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(output.stdout)).toStrictEqual({
      ...UNOBSERVED,
      status: "observed",
      cohorts: [
        {
          build,
          piVersion: "1.10.0",
          ...counts,
          opportunities: 4,
          status: "observed",
          failureRate: null,
        },
      ],
    });
  });

  test("cannot record an incomplete sample and stops when the sampled bytes drift", async () => {
    const ledger = await createLedger();
    const { entry, history } = await samples(ledger);
    const saved = `${history}.original`;
    await rename(history, saved);
    const host = createHost(ledger, { tools: [tool(entry)] });
    await host.start();
    await observe(host, self, "missing");
    await host.endRun();
    await assertUnobserved(ledger);
    await copyFile(saved, history);
    await host.start("reload");
    await observe(host, self, "drifted");
    await appendFile(history, "// changed\n");
    await host.endRun();
    await copyFile(saved, history);
    await observe(host, original, "restored");
    await host.endRun();
    await assertUnobserved(ledger);
    await host.command("on");
    expect(host.notices.at(-1)?.text).toBe(
      `Harness feedback is on for this session. Ledger: ${ledger.file}. Could not verify or confirm writing 1 search outcomes.`,
    );
  });

  test("turning off discards pending results, including while a flush rechecks the deployment", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    const host = createHost(ledger, { tools: [tool(entry)] });
    await host.start();
    await observe(host, self, "pending");
    await host.command("off");
    await observe(host, original, "disabled");
    await host.endRun();
    await assertUnobserved(ledger);
    await host.command("on");
    await host.start("reload");
    await observe(host, self, "racing");
    const flushing = host.endRun();
    await host.command("off");
    await flushing;
    await assertUnobserved(ledger);
    await host.command("on");
    await host.start("reload");
    await observe(host, self, "discarded-on-switch");
    await host.switchSession(createSession("fresh"), "new");
    await observe(host, original, "new-session");
    await host.endRun();
    await expect(outcomeRows(ledger)).resolves.toMatchObject([{ ...OTHER, piVersion: "1.10.0" }]);
  });

  test("records count-only source revisions that survive compaction and separate Pi versions", async () => {
    const ledger = await createLedger();
    const { entry, history } = await samples(ledger);
    const host = createHost(ledger, {
      session: createSession(ORIGIN_SESSION),
      tools: [tool(entry)],
      hasUI: false,
    });
    const a = await fingerprint(ledger, entry);
    await host.start();
    await observe(
      host,
      (id) => result([{ ...hit(id), excerpt: PRIVATE_EXCERPT, session: PRIVATE_HIT_SESSION }]),
      "self-A",
      false,
      PRIVATE_QUERY,
    );
    await host.endRun();
    await appendFile(history, "// revision B\n");
    const b = await fingerprint(ledger, entry);
    expect(b).not.toBe(a);
    const fresh = host.reopen();
    await fresh.start("reload");
    await observe(
      fresh,
      () =>
        result([
          {
            id: "original",
            source: "user",
            excerpt: PRIVATE_EXCERPT,
            session: PRIVATE_HIT_SESSION,
          },
        ]),
      "user-B",
      false,
      PRIVATE_QUERY,
    );
    await fresh.endRun();
    const first = {
      type: "search-outcome",
      id: rowId(2),
      at: rowAt(1),
      build: a,
      piVersion: "1.10.0",
      ...SELF,
    };
    const second = {
      type: "search-outcome",
      id: rowId(4),
      at: rowAt(1),
      build: b,
      piVersion: "1.10.0",
      ...OTHER,
    };
    const third = {
      type: "search-outcome",
      id: rowId(9),
      at: rowAt(9),
      build: a,
      piVersion: "1.9.0",
      failures: 0,
      successes: 2,
      unknown: 0,
      withOtherMaterial: 1,
    };
    await expect(outcomeRows(ledger)).resolves.toStrictEqual([first, second]);
    await appendFile(ledger.file, `${JSON.stringify(third)}\n`);
    await assertRawOutcomes(ledger, [first, second, third]);
    const output = await ledger.cli(["outcomes"]);
    expect(output).toMatchObject({ code: 0, stderr: "" });
    assertNoMarkers(`${output.stdout}${output.stderr}`, [...PRIVATE_INPUT, ORIGIN_SESSION]);
    const cohorts = [
      {
        build: a,
        piVersion: "1.10.0",
        ...SELF,
        opportunities: 1,
        status: "observed",
        failureRate: 1,
      },
      {
        build: a,
        piVersion: "1.9.0",
        ...NONE,
        successes: 2,
        withOtherMaterial: 1,
        opportunities: 2,
        status: "observed",
        failureRate: 0,
      },
      {
        build: b,
        piVersion: "1.10.0",
        ...OTHER,
        opportunities: 1,
        status: "observed",
        failureRate: 0,
      },
    ];
    expect(JSON.parse(output.stdout)).toStrictEqual({
      ...UNOBSERVED,
      status: "observed",
      cohorts: cohorts.toSorted((left, right) =>
        `${left.build}:${left.piVersion}`.localeCompare(`${right.build}:${right.piVersion}`),
      ),
    });
    await compactLedger(ledger.file, new Date("2100-01-01T00:00:00.000Z"), true);
    await assertRawOutcomes(ledger, [first, second, third]);
    await expect(outcomeRows(ledger)).resolves.toStrictEqual([first, second, third]);
    await expect(ledger.cli(["outcomes"])).resolves.toStrictEqual(output);
  });
});

describe("search outcome commands", () => {
  test.skipIf(process.platform === "win32")(
    "rejects a readable named pipe in place of a regular source",
    async () => {
      const ledger = await createLedger();
      const { entry, history } = await samples(ledger);
      await unlink(history);
      const box = await sandbox();
      const pipe = await box.run("make-pipe", "mkfifo", [history]);
      await expect(pipe.result()).resolves.toMatchObject({ exit: [0, null] });
      await box.run("pipe-writer", process.execPath, [
        "--eval",
        "require('node:fs').writeFileSync(process.argv[1], 'synthetic source')",
        history,
      ]);
      await expect(ledger.cli(["outcomes", "--fingerprint", entry])).resolves.toStrictEqual(
        FINGERPRINT_FAILURE,
      );
    },
  );
  test("keeps the versioned identity of unchanged synthetic source bytes", async () => {
    const ledger = await createLedger();
    const { entry } = await samples(ledger);
    await expect(fingerprint(ledger, entry)).resolves.toBe(
      "a61d5cfe05a98cc78072a15f42824f458daa5dba2437535af5dfe35892f88618",
    );
  });

  test("rejects a directory in place of a sampled source", async () => {
    const ledger = await createLedger();
    const { entry, history } = await samples(ledger);
    await unlink(history);
    await mkdir(history);
    await expect(ledger.cli(["outcomes", "--fingerprint", entry])).resolves.toStrictEqual(
      FINGERPRINT_FAILURE,
    );
  });

  test("changes the fingerprint for any one of the six sampled source files", async () => {
    const ledger = await createLedger();
    const { root, entry } = await samples(ledger);
    const baseline = await fingerprint(ledger, entry);
    for (const file of FILES) {
      const path = join(root, file);
      const saved = `${path}.original`;
      await copyFile(path, saved);
      await appendFile(path, "// independently changed\n");
      await expect(fingerprint(ledger, entry)).resolves.not.toBe(baseline);
      await rename(saved, path);
      await expect(fingerprint(ledger, entry)).resolves.toBe(baseline);
    }
  });

  test("rejects incomplete, relative, and incorrect Search layouts", async () => {
    const ledger = await createLedger();
    const { root, entry, history } = await samples(ledger);
    const renamed = join(root, "renamed", "index.ts");
    await mkdir(dirname(renamed));
    for (const file of ["index.ts", "history.ts", "search.ts"]) {
      await copyFile(join(dirname(entry), file), join(dirname(renamed), file));
    }
    for (const path of [relative(cwd(), entry), history, renamed]) {
      await expect(ledger.cli(["outcomes", "--fingerprint", path])).resolves.toStrictEqual(
        FINGERPRINT_FAILURE,
      );
    }
    await unlink(history);
    await expect(ledger.cli(["outcomes", "--fingerprint", entry])).resolves.toStrictEqual(
      FINGERPRINT_FAILURE,
    );
    await copyFile(join(dirname(renamed), "history.ts"), history);
    await unlink(entry);
    await symlink(renamed, entry);
    await expect(ledger.cli(["outcomes", "--fingerprint", entry])).resolves.toStrictEqual(
      FINGERPRINT_FAILURE,
    );
  });

  test("refuses every symlinked dependency even when its target shares the file name", async () => {
    const ledger = await createLedger();
    const { root, entry } = await samples(ledger);
    const baseline = await fingerprint(ledger, entry);
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    for (const file of FILES.slice(1)) {
      const path = join(root, file);
      const target = join(elsewhere, basename(file));
      await rename(path, target);
      await symlink(target, path);
      const output = await ledger.cli(["outcomes", "--fingerprint", entry]);
      expect({ file, ...output }).toStrictEqual({ file, ...FINGERPRINT_FAILURE });
      await unlink(path);
      await rename(target, path);
      await expect(fingerprint(ledger, entry)).resolves.toBe(baseline);
    }
  });

  test.each(
    [["--all"], ["--fingerprint"], ["--fingerprint", "/tmp/source", "extra"], ["one", "two"]].map(
      (args) => ({ args, label: args.join(" ") }),
    ),
  )("rejects outcomes arguments $label", async ({ args }) => {
    const ledger = await createLedger();
    await expect(ledger.cli(["outcomes", ...args])).resolves.toStrictEqual({
      code: 2,
      stdout: "",
      stderr:
        "Usage:\n  pi-feedback outcomes [ledger.jsonl | --fingerprint /absolute/path/to/pi-search/index.ts]\n",
    });
  });

  test("aggregates only count rows, with exact cohort ordering and unknown and zero boundaries", async () => {
    const ledger = await createLedger();
    const other = await createLedger();
    await assertUnobserved(ledger);
    const zero = searchOutcome(3, { ...NONE, build: BUILD_B });
    const zeroCohort = {
      ...NONE,
      build: BUILD_B,
      piVersion: "1.10.0",
      opportunities: 0,
      status: "unobserved",
      failureRate: null,
    };
    await other.writeRows([zero]);
    const onlyZero = await ledger.cli(["outcomes", other.file]);
    expect(JSON.parse(onlyZero.stdout)).toStrictEqual({
      ...UNOBSERVED,
      cohorts: [zeroCohort],
    });
    await ledger.writeRows([searchOutcome(8, { ...OTHER })]);
    await other.writeRows([
      zero,
      signal(1, PRIVATE_HIT_SESSION, { error: `${PRIVATE_QUERY} ${PRIVATE_EXCERPT}` }),
      searchOutcome(4, { ...UNKNOWN, piVersion: "1.9.0" }),
      searchOutcome(5, { ...SELF }),
      searchOutcome(6, { ...OTHER, successes: 3, withOtherMaterial: 2 }),
      searchOutcome(7, { ...SELF, piVersion: "1.9.0" }),
    ]);
    await appendFile(other.file, "{broken\n");
    const output = await ledger.cli(["outcomes", other.file]);
    expect(output).toMatchObject({ code: 0, stderr: "Skipped 1 unreadable ledger lines.\n" });
    assertNoMarkers(`${output.stdout}${output.stderr}`, PRIVATE_INPUT);
    expect(JSON.parse(output.stdout)).toStrictEqual({
      ...UNOBSERVED,
      status: "observed",
      cohorts: [
        {
          build: BUILD_A,
          piVersion: "1.10.0",
          failures: 1,
          successes: 3,
          unknown: 0,
          withOtherMaterial: 2,
          opportunities: 4,
          failureRate: 0.25,
          status: "observed",
        },
        {
          build: BUILD_A,
          piVersion: "1.9.0",
          failures: 1,
          successes: 0,
          unknown: 1,
          withOtherMaterial: 0,
          opportunities: 2,
          failureRate: null,
          status: "observed",
        },
        zeroCohort,
      ],
    });
  });
});
