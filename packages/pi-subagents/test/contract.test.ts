import { Schema } from "effect";
import { describe, expect, test } from "vitest";
import {
  CHILD_BOOTSTRAP,
  CHILD_REQUEST,
  CHILD_RESPONSE,
  RUN_RECORD,
  SAVED_STATE,
  STRICT,
  TEXT,
  TOOL_ANSWERS,
  TOOL_ARGS,
  TOOL_DEFAULTS,
  TOOL_NAMES,
  messageText,
  reportText,
  spawnRefusal,
} from "../contract.ts";

const model = { provider: "router", model: "auto", thinking: "max" } as const;
const replySchema = {
  type: "object",
  properties: { verdict: { type: "string" } },
  required: ["verdict"],
};
const main = { kind: "main", conversation: "parent" } as const;
const child = { kind: "subagent", conversation: "child", name: "review" } as const;
const decodeSpawn = Schema.decodeUnknownSync(TOOL_ARGS.spawn, STRICT);

const agent = {
  conversation: "child",
  name: "review",
  sessionFile: "/tmp/subagents/child.jsonl",
  model,
  location: null,
  tools: [],
  replySchema,
  archived: false,
  run: { id: "run-1", first: "message-1", stop: null },
  latestOutcome: null,
};

const bootstrap = {
  version: 1,
  parentSession: "parent",
  conversation: "child",
  run: "run-1",
  askReply: true,
  replySchema,
  allowedCallableTools: [TOOL_NAMES.send, TOOL_NAMES.answer, TOOL_NAMES.list],
};

describe("tool arguments", () => {
  test("keeps missing fields absent and specifies the Roam defaults separately", () => {
    expect(decodeSpawn({ name: "review", task: "Review the change" })).toStrictEqual({
      name: "review",
      task: "Review the change",
    });
    expect(TOOL_DEFAULTS).toStrictEqual({
      context: "fresh",
      wait: false,
      once: false,
      archive: false,
      archived: false,
    });
    expect(Object.values(TOOL_NAMES)).toStrictEqual([
      "pi__subagents__tools__spawn",
      "pi__subagents__tools__send",
      "pi__subagents__tools__answer",
      "pi__subagents__tools__update",
      "pi__subagents__tools__stop",
      "pi__subagents__tools__list",
    ]);
  });

  test("preserves an explicit reset on update and distinguishes it from an empty allowlist", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ARGS.update, STRICT);
    expect(decode({ name: "review" })).toStrictEqual({ name: "review" });
    expect(decode({ name: "review", model: null, location: null, tools: null })).toStrictEqual({
      name: "review",
      model: null,
      location: null,
      tools: null,
    });
    expect(decode({ name: "review", tools: [] }).tools).toStrictEqual([]);
  });

  test("counts names in Unicode code points and does not trim caller text", () => {
    const name = "🦊".repeat(200);
    expect(decodeSpawn({ name, task: " " })).toStrictEqual({ name, task: " " });
    expect(() => decodeSpawn({ name: `${name}a`, task: "Review" })).toThrow(/name/u);
  });

  test.each([
    { name: "" },
    { task: "" },
    { model: { provider: "router", model: "auto" } },
    { model: { ...model, thinking: "on" } },
    { context: "resume" },
    { location: { folder: "relative" } },
    { tools: [""] },
    { max_turns: 1 },
    { wait: null },
    { schema: [] },
  ])("rejects malformed spawn arguments: %j", (patch) => {
    expect(() => decodeSpawn({ name: "review", task: "Review", ...patch })).toThrow(
      /name|task|model|context|location|tools|max_turns|wait|schema/u,
    );
  });

  test("keeps fork, explicit model, full path, and reply-schema keywords", () => {
    const args = {
      name: "review",
      task: "Review",
      model,
      location: { folder: "C:/project", machine: "local" },
      context: "fork",
      tools: ["read"],
      once: true,
      schema: replySchema,
    };
    expect(decodeSpawn(args)).toStrictEqual(args);
  });

  test("uses Roam's semantic refusal order before registration", () => {
    const args = { name: "main", task: "Review", schema: { type: "array" } };
    expect(spawnRefusal(decodeSpawn(args))).toBe("subagents: schema needs wait or once");
    expect(spawnRefusal(decodeSpawn({ ...args, wait: true }))).toBe(
      'subagents: `schema` is a JSON Schema of an object (`type: "object"`)',
    );
    expect(spawnRefusal(decodeSpawn({ ...args, once: true, schema: replySchema }))).toBe(
      "subagents: main names the main agent; give the subagent another name",
    );
    expect(
      spawnRefusal(decodeSpawn({ ...args, name: "review", once: true, schema: replySchema })),
    ).toBeUndefined();
  });

  test("accepts send to main but rejects spawn-only fields on send", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ARGS.send, STRICT);
    const send = { to: "main", message: "Question" };
    expect(decode(send)).toStrictEqual(send);
    expect(() => decode({ ...send, once: true })).toThrow(/once/u);
    expect(() => decode({ ...send, schema: replySchema })).toThrow(/schema/u);
    expect(() => decode({ ...send, message: "" })).toThrow(/message/u);
    expect(() => decode({ ...send, timeout: 1 })).toThrow(/timeout/u);
  });

  test("accepts polling, stop-and-archive, and archived listing without conflating flags", () => {
    expect(Schema.decodeUnknownSync(TOOL_ARGS.answer, STRICT)({ name: "review" })).toStrictEqual({
      name: "review",
    });
    expect(
      Schema.decodeUnknownSync(TOOL_ARGS.stop, STRICT)({ name: "review", archive: true }),
    ).toStrictEqual({
      name: "review",
      archive: true,
    });
    const decodeList = Schema.decodeUnknownSync(TOOL_ARGS.list, STRICT);
    expect(decodeList({})).toStrictEqual({});
    expect(decodeList({ archived: true })).toStrictEqual({ archived: true });
    expect(() => decodeList({ archive: true })).toThrow(/archive/u);
  });
});

describe("tool answers", () => {
  test("decodes each spawn answer without silently discarding any fields", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ANSWERS.spawn, STRICT);
    const answers = [
      { name: "review", conversation: "child", tools: [], note: TEXT.forkUncached },
      { text: "Done" },
      { result: { verdict: "pass" } },
      { error: TEXT.missingReply },
    ];
    expect(answers.map((answer) => decode(answer))).toStrictEqual(answers);
    expect(() => decode({})).toThrow(/text|result|error|name/u);
    expect(() => decode({ result: {}, text: "Done" })).toThrow(/unexpected|text|result/u);
  });

  test("send waits for text or error, never a structured reply", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ANSWERS.send, STRICT);
    expect(decode({ sent: true })).toStrictEqual({ sent: true });
    expect(decode({ text: "Done" })).toStrictEqual({ text: "Done" });
    expect(decode({ error: TEXT.userStopped })).toStrictEqual({ error: TEXT.userStopped });
    expect(() => decode({ result: {} })).toThrow(/result/u);
  });

  test("polling distinguishes no answer, final answer, failure and stop from working", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ANSWERS.answer, STRICT);
    const answers = [
      { state: "working" },
      { state: "idle" },
      { state: "idle", text: "Done", result: { verdict: "pass" } },
      { state: "failed", text: TEXT.failed("error", "No provider") },
      { state: "stopped", text: TEXT.userStopped },
    ];
    expect(answers.map((answer) => decode(answer))).toStrictEqual(answers);
    expect(() => decode({ state: "working", text: "Partial answer" })).toThrow(/text/u);
  });

  test("retains the update note and accepts only a positive stop acknowledgement", () => {
    const update = { updated: true, tools: [], note: TEXT.updateNote };
    expect(Schema.decodeUnknownSync(TOOL_ANSWERS.update, STRICT)(update)).toStrictEqual(update);
    const decode = Schema.decodeUnknownSync(TOOL_ANSWERS.stop, STRICT);
    expect(decode({ stopped: true })).toStrictEqual({ stopped: true });
    expect(() => decode({ stopped: false })).toThrow(/stopped/u);
  });

  test("retains both inherited and empty lists, and offers only when included", () => {
    const decode = Schema.decodeUnknownSync(TOOL_ANSWERS.list, STRICT);
    const row = {
      name: "review",
      conversation: "child",
      state: "idle",
      model,
      location: null,
      tools: null,
      archived: false,
    };
    expect(decode({ agents: [row] })).toStrictEqual({ agents: [row] });
    const answer = {
      agents: [{ ...row, tools: [], location: { folder: "/project", machine: "local" } }],
      tools: [{ name: "read", about: "Read files." }],
    };
    expect(decode(answer)).toStrictEqual(answer);
  });
});

describe("saved records and RPC", () => {
  test("reopens versioned state with saved identity and rejects a different version", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE), STRICT);
    const record = { version: 1, owner: "parent", agents: [agent], messages: [] };
    expect(decode(JSON.stringify(record))).toStrictEqual(record);
    expect(() => decode(JSON.stringify({ ...record, version: 2 }))).toThrow(/version/u);
  });

  test("retains both endpoints, an obligation and full report text", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE), STRICT);
    const record = {
      version: 1,
      owner: "parent",
      agents: [agent],
      messages: [
        { id: "question", from: main, to: child, text: "Review", answer: "report", held: true },
        { id: "report", from: child, to: main, text: "Done\nIn full", answer: "none" },
      ],
    };
    expect(decode(JSON.stringify(record))).toStrictEqual(record);
    expect(() =>
      decode(
        JSON.stringify({
          ...record,
          messages: [{ ...record.messages[0], answer: "unknown" }],
        }),
      ),
    ).toThrow(/answer/u);
  });

  test("binds the outcome to its run record", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(RUN_RECORD), STRICT);
    const record = { run: "run-1", state: "ended", outcome: { state: "answered", text: "Done" } };
    expect(decode(JSON.stringify(record))).toStrictEqual(record);
    expect(() => decode(JSON.stringify({ ...record, run: "" }))).toThrow(/run/u);
  });

  test("binds a run's bootstrap to its session and preserves the reply schema", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_BOOTSTRAP), STRICT);
    expect(decode(JSON.stringify(bootstrap))).toStrictEqual(bootstrap);
    expect(() => decode(JSON.stringify({ ...bootstrap, replySchema: { type: "array" } }))).toThrow(
      /type/u,
    );
  });

  test("carries only child actions, without allowing the child to specify a sender", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_REQUEST), STRICT);
    const requests = [
      { action: "send", args: { to: "main", message: "Question" } },
      { action: "answer", args: { name: "review" } },
      { action: "list", args: {} },
    ];
    expect(requests.map((request) => decode(JSON.stringify(request)))).toStrictEqual(requests);
    expect(() =>
      decode(JSON.stringify({ action: "spawn", args: { name: "nested", task: "Run" } })),
    ).toThrow(/action/u);
    expect(() => decode(JSON.stringify({ ...requests[0], from: main }))).toThrow(/from/u);
  });

  test("correlates the response action with the matching answer shape", () => {
    const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_RESPONSE), STRICT);
    expect(decode('{"action":"send","answer":{"sent":true}}')).toStrictEqual({
      action: "send",
      answer: { sent: true },
    });
    expect(decode('{"error":"Refused"}')).toStrictEqual({ error: "Refused" });
    expect(() => decode('{"action":"answer","answer":{"sent":true}}')).toThrow(/state|sent/u);
  });
});

describe("sender text", () => {
  test("prefixes input and report text with escaped sender attributes", () => {
    const from = { ...child, name: 'a<&">', conversation: 'child"id' };
    expect(messageText(from, "/not-a-command\nnext line")).toBe(
      '<sender kind="conversation" conversation="child&quot;id" name="a&lt;&amp;&quot;&gt;"/>\n/not-a-command\nnext line',
    );
    expect(reportText(from, { state: "failed", text: TEXT.failed("error", "First\nSecond") })).toBe(
      '<sender kind="subagent" conversation="child&quot;id" name="a&lt;&amp;&quot;&gt;" outcome="failed"/>\nFailed: error. First\nSecond',
    );
  });
});
