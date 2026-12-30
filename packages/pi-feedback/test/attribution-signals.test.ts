import { describe, expect, test } from "vitest";
import { sanitizeBashToolResult } from "../../pi-claude/output-safety.ts";
import { deriveGroups } from "../queue.ts";
import { builtin, createHost, createLedger, createSession } from "./support/index.ts";

const path = "/tmp/claude-1/-home-u-dev-x/0a1b/scratchpad/z5.png";
const missing = `ENOENT: no such file or directory, access '${path}'`;
const content = (text: string) => [{ type: "text", text }] as const;
const failure = (text: string) => ({ result: { content: content(text) }, isError: true });
const success = { result: { content: content("OK") }, isError: false };
const parent = { name: "codemode", id: "outer" };
const read = { name: "read", id: "nested-read", parent: "outer", args: { path } };
const writer = {
  name: "bash",
  id: "writer",
  parent: "outer",
  args: { command: `sips x --out ${path}` },
};
const rethrow = (text: string) => `Script failed\nScript error:\n${text}`;
const binaryAdvice =
  "If the current Pi tools provide shell access, use available utilities such as file, otool, or strings instead of cat for executables.";
const base64Advice =
  "If the current Pi tools can save encoded data, write it to a file instead of printing it. Check its type or size if a tool can do so.";
const binaryNotice = `[Binary-like bash output quarantined by pi-claude and kept out of context (4,124 characters; exit code 1 (0.2s)). ${binaryAdvice}]`;
const base64Notice = `[Base64-like bash output quarantined by pi-claude and kept out of context (9,035 characters). ${base64Advice}]\n\nCommand timed out after 1 seconds`;
const bashStructured = (output: string, exit_code: number) => ({
  output,
  exit_code,
  truncated: false,
  wall_time_seconds: 0.2,
});
const exit = (code: number) => `\n\nCommand exited with code ${code}`;

const fields = (row: object, keys: ReadonlyArray<string>) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => keys.includes(key)));

describe("nested failures recorded by the host", () => {
  test.each([
    [
      "overlapping writer",
      writer,
      ["start peer", "read", "end peer"],
      { cause: "parallel-batch" },
      { records: 0, excluded: 1 },
    ],
    [
      "overlapping read-only peer",
      { name: "inspect_path", id: "inspect", parent: "outer", args: { path } },
      ["start peer", "read", "end peer"],
      {},
      { records: 1, excluded: 0 },
    ],
    [
      "writers only before and after",
      writer,
      ["start peer", "end peer", "read", "late writer"],
      {},
      { records: 1, excluded: 0 },
    ],
  ] as const)("records one nested missing read with %s", async (_, peer, order, cause, counts) => {
    const ledger = await createLedger();
    const host = createHost(ledger, {
      tools: [
        builtin("read"),
        builtin("bash"),
        {
          name: "inspect_path",
          sourceInfo: { path: "<fixture-inspector>", source: "extension" },
          annotations: { readOnlyHint: true },
        },
      ],
    });
    const assistantBash = {
      name: "bash",
      id: "assistant-bash",
      args: { command: `rm -f '${path}'` },
    };
    await host.start();
    await host.assistant([assistantBash, parent]);
    await host.call(assistantBash, success);
    await host.startCall(parent);
    const actions = {
      "start peer": async () => host.startCall(peer),
      "end peer": async () => host.endCall(peer, success),
      read: async () => host.call(read, failure(missing)),
      "late writer": async () => host.call({ ...writer, id: "late-writer" }, success),
    };
    for (const action of order) {
      await actions[action]();
    }
    await host.endCall(parent, failure(rethrow(missing)));
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(
      events.map((row) => fields(row, ["type", "owner", "tool", "error", "cause", "toolCallId"])),
    ).toStrictEqual([
      {
        type: "signal",
        owner: "unattributed",
        tool: "read",
        error: missing,
        toolCallId: "nested-read",
        ...cause,
      },
    ]);
    expect(deriveGroups(events)).toMatchObject([{ tool: "read", ...counts }]);
  });

  test.each([
    [
      "rethrowing an ordinary Bash exit",
      "bash",
      "Command exited with code 1",
      "Command exited with code 1",
      [{ tool: "bash", records: 0, excluded: 1, ready: false, rank: 0 }],
    ],
    [
      "failing independently after catching the child",
      "bash",
      "Command exited with code 1",
      "boom",
      [
        { tool: "codemode", records: 1, excluded: 0 },
        { tool: "bash", records: 0, excluded: 1 },
      ],
    ],
    [
      "repeating the failed feedback result",
      "harness_feedback",
      "Could not write the ledger",
      "Could not write the ledger",
      [{ tool: "codemode", records: 1, excluded: 0 }],
    ],
  ] as const)(
    "preserves nested failure provenance when %s",
    async (_, tool, error, script, groups) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      await host.start();
      await host.startCall(parent);
      await host.call(
        { name: tool, id: "child", parent: "outer", args: { command: "exit 1" } },
        failure(error),
      );
      await host.endCall(parent, failure(rethrow(script)));
      const { events, skipped } = await ledger.read();
      expect(skipped).toBe(0);
      expect(deriveGroups(events)).toMatchObject(groups);
      const expected = {
        "rethrowing an ordinary Bash exit": [{ tool: "bash", error }],
        "failing independently after catching the child": [
          { tool: "bash", error },
          { tool: "codemode", error: rethrow(script) },
        ],
        "repeating the failed feedback result": [{ tool: "codemode", error: rethrow(script) }],
      };
      expect(events.map((row) => fields(row, ["type", "owner", "tool", "error"]))).toStrictEqual(
        expected[_].map((row) => ({ type: "signal", owner: "unattributed", ...row })),
      );
    },
  );

  test("keeps the assistant batch for a direct failure after nested calls", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const directRead = { name: "read", id: "direct-read", args: read.args };
    const directWrite = { name: "bash", id: "direct-writer", args: writer.args };
    await host.start();
    await host.assistant([directRead, directWrite, parent]);
    await host.startCall(directWrite);
    await host.startCall(parent);
    await host.call({ ...writer, id: "unrelated-child", args: { command: "echo OK" } }, success);
    await host.endCall(parent, success);
    await host.call(directRead, failure(missing));
    await host.endCall(directWrite, success);
    await expect(ledger.read()).resolves.toMatchObject({
      skipped: 0,
      events: [
        {
          type: "signal",
          owner: "unattributed",
          tool: "read",
          error: missing,
          toolCallId: "direct-read",
          cause: "parallel-batch",
        },
      ],
    });
  });

  test("attributes genuine Claude quarantine and scratch permissions but not quoted output or missing files", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger, { model: { provider: "openai", id: "gpt-6.2-sol" } });
    const binary = "\0".repeat(4096);
    const base64 = "A".repeat(9000);
    const base64Suffix = "\n\nCommand timed out after 1 seconds";
    const quoted =
      'src.ts:42: "Bash output safety: use metadata."\ngrep: missing.ts: No such file or directory';
    const assertion = 'AssertionError: expected "binary-like bash output quarantined by pi-claude"';
    const permission =
      "ls: cannot open directory '/tmp/claude-1/project/scratchpad/locked': Permission denied";
    const absent =
      "ls: cannot access '/tmp/claude-1/project/scratchpad/missing': No such file or directory";
    const cases = [
      {
        result: {
          content: content(quoted + exit(2)),
          structuredContent: bashStructured(quoted, 2),
        },
        text: quoted + exit(2),
        owner: "unattributed",
      },
      {
        result: {
          content: content(assertion + exit(1)),
          structuredContent: bashStructured(assertion, 1),
        },
        text: assertion + exit(1),
        owner: "unattributed",
      },
      {
        result: {
          content: content(binaryNotice + exit(1)),
          structuredContent: bashStructured(binaryNotice, 1),
        },
        text: binaryNotice + exit(1),
        owner: "unattributed",
      },
      {
        result: sanitizeBashToolResult(content(binary + exit(1)), bashStructured(binary, 1)),
        text: binaryNotice,
        owner: "pi-claude",
      },
      {
        result: sanitizeBashToolResult(content(base64 + base64Suffix)),
        text: base64Notice,
        owner: "pi-claude",
      },
      {
        result: {
          content: content(permission + exit(2)),
          structuredContent: bashStructured(permission, 2),
        },
        text: permission + exit(2),
        owner: "pi-claude",
      },
      {
        result: {
          content: content(absent + exit(2)),
          structuredContent: bashStructured(absent, 2),
        },
        text: absent + exit(2),
        owner: "unattributed",
      },
    ];
    await host.start();
    await host.startCall(parent);
    for (const [index, { result }] of cases.entries()) {
      await host.call(
        { name: "bash", id: `bash-${index}`, parent: "outer" },
        { result, isError: true },
      );
    }
    await host.endCall(parent, success);
    const actual = "Bash output quarantine hid the diagnostics needed to fix the test.";
    const result = await host.submit({
      kind: "tool_error",
      area: "pi",
      component: "bash",
      summary: "Quarantined output",
      expected: "The diagnostics",
      actual,
      impact: "slowed",
    });
    expect(result.details).toMatchObject({ status: "recorded", owner: "pi-claude" });
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(
      events.map((row) =>
        fields(row, ["type", "tool", "owner", "model", "error", "actual", "toolCallId"]),
      ),
    ).toStrictEqual([
      ...cases.map(({ text, owner }, index) => ({
        type: "signal",
        tool: "bash",
        toolCallId: `bash-${index}`,
        owner,
        model: "openai/gpt-6.2-sol",
        error: text,
      })),
      { type: "report", owner: "pi-claude", model: "openai/gpt-6.2-sol", actual },
    ]);
  });

  test("groups failed peer message aliases without losing the reason", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    const messages = [
      "Not delivered. Busy.\nid m-54dc",
      "Not delivered. Busy.\nid m-abcd",
      "Not delivered. Offline.\nid m-abcd",
    ];
    await host.start();
    for (const [index, error] of messages.entries()) {
      await host.failure("peers_send", `send-${index}`, error);
    }
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events.map((row) => fields(row, ["error"]))).toStrictEqual(
      messages.map((error) => ({ error })),
    );
    expect(deriveGroups(events)).toMatchObject([
      { fingerprint: "peers_send: Not delivered. Busy.", records: 2, sessions: 1 },
      { fingerprint: "peers_send: Not delivered. Offline.", records: 1, sessions: 1 },
    ]);
  });
});

const ordinaryHead = "Command output:\n";
const ownedHead = "EACCES: /tmp/claude-501/x/scratchpad/a\n";
const lengths = ["short", "long"] as const;
const statuses = [
  {
    title: "exit",
    tail: exit(17),
    head: ordinaryHead,
    owner: "unattributed",
    records: 0,
    excluded: 2,
    ready: false,
    rank: 0,
  },
  {
    title: "timeout",
    tail: "\n\nCommand timed out after 60 seconds",
    head: ordinaryHead,
    owner: "unattributed",
    records: 2,
    excluded: 0,
    ready: false,
    rank: 4,
  },
  {
    title: "abort",
    tail: "\n\nCommand aborted",
    head: ordinaryHead,
    owner: "unattributed",
    records: 2,
    excluded: 0,
    ready: false,
    rank: 4,
  },
  {
    title: "missing exit code",
    tail: "\n\nCommand terminated without an exit code",
    head: ordinaryHead,
    owner: "unattributed",
    records: 2,
    excluded: 0,
    ready: false,
    rank: 4,
  },
  {
    title: "owned exit",
    tail: exit(255),
    head: ownedHead,
    owner: "pi-claude",
    records: 2,
    excluded: 0,
    ready: true,
    rank: 4,
  },
  {
    title: "exit followed by truncation",
    tail: "\nCommand exited with code 1\n[output cut off]",
    head: ordinaryHead,
    owner: "unattributed",
    records: 2,
    excluded: 0,
    ready: false,
    rank: 4,
  },
];
const token = `sk-${"QZX".repeat(12)}`;

function diagnostic(size: (typeof lengths)[number], head: string, tail: string) {
  const headPad = "x".repeat(1678 - head.length - "[<secret>]".length);
  const tailPad = "z".repeat(319 - tail.length - "[<secret>]".length);
  return {
    short: {
      error: `${head}[${token}] 🌱\ud800 [${token}]${tail}`,
      saved: `${head}[<secret>] 🌱� [<secret>]${tail}`,
    },
    long: {
      error: `${head}[${token}]${headPad}🌱${"y".repeat(207)}𐍈${tailPad}[${token}]${tail}`,
      saved: `${head}[<secret>]${headPad}…${tailPad}[<secret>]${tail}`,
    },
  }[size];
}

describe("saved Bash status after cleaning", () => {
  test.each(lengths.flatMap((size) => statuses.map((status) => ({ size, ...status }))))(
    "retains $size $title diagnostics and feeds the queue",
    async ({ size, head, tail, owner, records, excluded, ready, rank }) => {
      const ledger = await createLedger();
      const sessions = ["first-session", "second-session"];
      const host = createHost(ledger, { session: createSession(sessions[0]) });
      const { error, saved } = diagnostic(size, head, tail);
      await host.start();
      await host.failure("bash", "first", error);
      await host.switchSession(createSession(sessions[1]), "new");
      await host.failure("bash", "second", error);
      const { events, skipped } = await ledger.read();
      const lines = await ledger.readLines();
      expect(lines).toHaveLength(3);
      expect(lines.at(-1)).toBe("");
      for (const [index, line] of lines.slice(0, 2).entries()) {
        expect(JSON.parse(line)).toStrictEqual(events[index]);
      }
      expect(skipped).toBe(0);
      expect(
        events.map((row) => fields(row, ["type", "tool", "error", "owner", "session"])),
      ).toStrictEqual(
        sessions.map((session) => ({ type: "signal", tool: "bash", error: saved, owner, session })),
      );
      expect(deriveGroups(events)).toMatchObject([
        { owner, records, excluded, sessions: records, rank, ready },
      ]);
    },
  );

  test.each([
    [1999, "x".repeat(1999)],
    [2000, "x".repeat(2000)],
    [2001, `${"x".repeat(1679)}…${"x".repeat(320)}`],
  ] as const)("clips only diagnostics above the 2000-unit limit: %i", async (size, saved) => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.failure("bash", "length", "x".repeat(size));
    await expect(ledger.read()).resolves.toMatchObject({ skipped: 0, events: [{ error: saved }] });
  });

  test.each([
    [1677, 320, `${"x".repeat(1677)}🌱…${"z".repeat(320)}`],
    [1678, 319, `${"x".repeat(1678)}…${"z".repeat(319)}`],
    [1679, 318, `${"x".repeat(1679)}…🛠${"z".repeat(318)}`],
  ] as const)(
    "keeps whole astral characters bordering the head cut at %i",
    async (head, tail, saved) => {
      const ledger = await createLedger();
      const host = createHost(ledger);
      const error = `${"x".repeat(head)}🌱${"y".repeat(210)}🛠${"z".repeat(tail)}`;
      await host.failure("bash", "surrogate-boundary", error);
      await expect(ledger.read()).resolves.toMatchObject({
        skipped: 0,
        events: [{ error: saved }],
      });
    },
  );

  test("keeps the historical malformed Unicode and exit regression well-formed", async () => {
    const ledger = await createLedger();
    const host = createHost(ledger);
    await host.failure("bash", "invalid-unicode", `${"x".repeat(1998)}🌱\ud800${exit(1)}`);
    const { events, skipped } = await ledger.read();
    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { error: `${"x".repeat(1679)}…${"x".repeat(289)}🌱�${exit(1)}` },
    ]);
    expect(deriveGroups(events)).toMatchObject([
      { records: 0, excluded: 1, ready: false, rank: 0 },
    ]);
  });
});
