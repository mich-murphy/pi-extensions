import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { integers, text } from "@hegeldev/hegel/generators";
import { Type } from "typebox";
import { assert, describe, expect, test } from "vitest";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings.ts";
import { applyBuiltinRewriteRules } from "../builtin-rewrite-rules.ts";
import {
  bashExchange,
  chose,
  choosing,
  customModel,
  decisionModel,
  fixture,
  staticModel,
  user,
} from "./router-fixture.ts";

const builtin = [{ kind: "builtin", rule_id: "compact_grep" }];
const custom = [{ kind: "custom", rule_id: "redact" }];
const prompt = "export default { rewrite() { return { systemPrompt: 'ok' }; } };";
const redact = `export default { rewrite(input) {
  const text = JSON.stringify(input.request.context.messages);
  return text.includes('late-marker')
    ? { messages: JSON.parse(text.replaceAll('late-marker', 'clean')) }
    : { systemPrompt: 'ok' };
} };`;

async function setup(model: object, rewrite_rules = custom, source = redact) {
  const f = await fixture();
  await f.publishRewrite(source);
  await f.publish(choosing("small/one"));
  await f.save({ ...model, rewrite_rules });
  const virtual = f.registry.find("router", "auto");
  assert(virtual !== undefined);
  return { ...f, virtual };
}

function compact(command: string, output: string) {
  const { assistant, result } = bashExchange(command, output);
  const { messages } = applyBuiltinRewriteRules(
    { request: { model: "auto", context: { messages: [assistant, result] }, options: {} } },
    { enabled: ["compact_grep"] },
  );
  const message = messages.at(-1);
  assert(message?.role === "toolResult");
  const block = message.content[0];
  assert(block?.type === "text");
  return block.text;
}

function lines(prefix: string, label: string, count: number) {
  return Array.from({ length: count }, (_, i) => `${prefix}${i + 1}:x0 10 ${label}\n`).join("");
}

const historyFields = ["details", "diagnostics", "nestedCalls", "arguments"] as const;
type HistoryField = (typeof historyFields)[number];

function toolHistory(field: HistoryField, path: string | undefined): Array<Message> {
  const { assistant, result } = bashExchange("echo test", "kept tool output");
  const [call] = assistant.content;
  assert(call?.type === "toolCall");
  const local: Record<string, string> = {};
  Reflect.set(local, "path", path);
  const candidates: Record<HistoryField, Array<Message>> = {
    details: [assistant, { ...result, details: local }],
    diagnostics: [
      { ...assistant, diagnostics: [{ type: "test", timestamp: 1, details: local }] },
      result,
    ],
    nestedCalls: [
      assistant,
      {
        ...result,
        nestedCalls: {
          complete: true,
          calls: [{ id: "nested", name: "read", status: "ok", arguments: local }],
        },
      },
    ],
    arguments: [
      { ...assistant, content: [{ ...call, arguments: { query: "test", nested: local } }] },
      result,
    ],
  };
  return candidates[field];
}

function checkHistory(messages: Array<Message> | undefined) {
  assert(messages !== undefined);
  const assistant = messages.find(
    (message): message is AssistantMessage => message.role === "assistant",
  );
  const tool = messages.find((message) => message.role === "toolResult");
  assert(assistant !== undefined && tool !== undefined);
  expect(tool.content).toStrictEqual([{ type: "text", text: "kept tool output" }]);
  expect(tool).not.toHaveProperty("details");
  expect(tool).not.toHaveProperty("nestedCalls");
  expect(assistant).not.toHaveProperty("diagnostics");
  return assistant;
}

describe("rewrite requests and shell expansion regressions", () => {
  test.each([
    ["control", "safe"],
    ["mutated", "late-marker"],
  ])("agent loop: %s after routing", async (_label, later) => {
    const f = await setup(customModel);
    const original = { role: "user", content: "safe", timestamp: 0 } as const;
    const message: { role: "user"; content: string; timestamp: number } = { ...original };
    const routed = await f.runtime.resolveModel(f.virtual, [message], {
      reason: "user",
      thinkingLevel: "off",
    });
    const copy = structuredClone([message]);
    message.content = later;
    const answer = await f.registry
      .streamSimple(routed.model, { messages: copy }, { sessionId: "session-1" })
      .result();
    expect(answer.stopReason).toBe("stop");
    expect(f.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(original);
  });

  test.each([
    ["control", "safe"],
    ["mutated", "late-marker"],
  ])("direct: %s during classification", async (_label, later) => {
    const f = await setup(decisionModel);
    const message = { role: "user" as const, content: "safe", timestamp: 0 };
    f.classify.mockImplementation(async () => {
      message.content = later;
      return chose("large/one");
    });
    const answer = await f.registry
      .streamSimple(f.virtual, { messages: [message] }, { sessionId: "session-1" })
      .result();
    expect(answer.stopReason).toBe("stop");
    expect(f.classify).toHaveBeenCalledOnce();
    expect(f.streamUpstream.mock.calls[0]?.[1].messages.at(-1)).toStrictEqual(user("safe"));
  });

  test.each([
    { label: "built-in", rules: builtin },
    { label: "custom", rules: custom },
  ])("direct: sends a tool declaration for $label", async ({ rules }) => {
    const f = await setup(staticModel, rules, prompt);
    const declaration = {
      name: "test",
      description: "Test tool",
      parameters: Type.Object({ path: Type.String() }),
    };
    const tool = { ...declaration, execute: () => "not called" };
    const answer = await f.registry
      .streamSimple(f.virtual, { messages: [user("hello")], tools: [tool] })
      .result();
    expect(answer.stopReason).toBe("stop");
    expect(f.streamUpstream.mock.calls[0]?.[1].messages[0]).toMatchObject({
      role: "system",
      toolsAdded: [declaration],
    });
    expect(f.streamUpstream.mock.calls[0]?.[1].messages[0]).not.toHaveProperty(
      "toolsAdded.0.execute",
    );
    expect(tool.execute()).toBe("not called");
  });

  const hiddenFiles = lines("", "x1", 15) + lines("", "x2", 15);
  test.each([
    ["grep -hn x*", hiddenFiles],
    ["rg --no-filename -n x* <input", hiddenFiles],
    ["grep -n 1*", lines("11:", "11", 15) + lines("12:", "12", 15)],
    ["grep -hn x?", hiddenFiles],
    ["grep -hn x[012]", hiddenFiles],
  ])("doesn't shorten expanded output from %s", (command, output) => {
    expect(compact(command, output)).toBe(output);
  });

  test.each([
    ["grep -hn 'x*' literal", "", ""],
    ["rg --no-filename -n 'x*' <literal", "", ""],
    ["grep -n '1*' literal", "", ""],
    ["grep -Hn x0 'literal*?['", "literal*?[:", " in literal*?["],
  ])("shortens a quoted pattern or literal path in %s", (command, prefix, suffix) => {
    expect(compact(command, lines(prefix, "sample", 30))).toBe(
      `${lines(prefix, "sample", 25)}[5 more matches${suffix}]\n`,
    );
  });

  test.each(["file:30:x:7:", "dir:part/file:30:"])(
    "leaves grep output unchanged when an unrecognized line could be a match: %s",
    (prefix) => {
      const output = `${lines("file:", "match", 29)}${prefix}${"x".repeat(300)}\n`;
      expect(compact("rg -n x", output)).toBe(output);
    },
  );

  test("keeps clearly non-match diagnostics without counting or trimming them", () => {
    const diagnostic = `rg: missing: ${"x".repeat(300)}\n`;
    const output = lines("file:", "match", 29) + diagnostic;
    expect(compact("rg -n x", output)).toBe(
      `${lines("file:", "match", 25)}[4 more matches in file]\n${diagnostic}`,
    );
  });

  test.each([
    ["grep", "(standard input)"],
    ["rg", "<stdin>"],
  ])("leaves %s output unchanged when it searches files and standard input", (tool, label) => {
    const files = ["a", "b", "c", "d", "e", "f", "g", "h"]
      .map((name) => lines(`${name}:`, "y".repeat(60), 26))
      .join("");
    const output = `${files}${label}:1:${"x".repeat(300)}\n`;
    expect(compact(`${tool} -Hn x a b c d e f g h -`, output)).toBe(output);
    expect(compact(`${tool} -Hn x a b c d e f g h`, files).length).toBeLessThan(files.length);
  });

  test.each([
    {
      format: "file:line:text",
      maxFiles: 12,
      command: () => "rg -n x",
      match: (name: string, n: number, body: string) => `${name}:${n}:${body}`,
      fileOf: (line: string) => line.split(":")[0],
      diagnostic: "plain diagnostic\n",
    },
    {
      format: "line:text",
      maxFiles: 1,
      command: () => "grep -n x file0",
      match: (_name: string, n: number, body: string) => `${n}:${body}`,
      fileOf: () => "file0",
      diagnostic: "plain diagnostic\n",
    },
    {
      format: "file:text",
      maxFiles: 12,
      command: (names: ReadonlyArray<string>) => `grep -H x ${names.join(" ")}`,
      match: (name: string, _n: number, body: string) => `${name}:${body}`,
      fileOf: (line: string) => line.split(":")[0],
      diagnostic: "",
    },
  ])(
    "shortened $format output respects every match limit",
    ({ maxFiles, command, match, fileOf, diagnostic }) => {
      assertHegel(propertySettings(), (tc) => {
        const fileCount = tc.draw(integers({ minValue: 1, maxValue: maxFiles }));
        const perFile = tc.draw(integers({ minValue: 30, maxValue: 35 }));
        const size = tc.draw(integers({ minValue: 225, maxValue: 325 }));
        const body = "x".repeat(size) + tc.draw(text({ alphabet: "abc 019.-/" }));
        const names = Array.from({ length: fileCount }, (_, i) => `file${i}`);
        const matching = names.flatMap((name) =>
          Array.from({ length: perFile }, (_, i) => `${match(name, i + 1, body)}\n`),
        );
        const output = matching.join("") + diagnostic;
        const shortened = compact(command(names), output);
        expect(shortened.length).toBeLessThan(output.length);
        expect(shortened).toContain(diagnostic);
        const matches = shortened.split("\n").filter((line) => line.includes("xxx"));
        expect(matches).toHaveLength(Math.min(200, 25 * fileCount));
        expect(Math.max(...matches.map((line) => line.length))).toBeLessThanOrEqual(250);
        for (const group of Map.groupBy(matches, fileOf).values()) {
          expect(group.length).toBeLessThanOrEqual(25);
        }
      });
    },
    propertyTimeout(5000),
  );

  test.each([
    { label: "array", args: [] },
    {
      label: "serialization error",
      args: {
        toJSON: () => {
          throw new Error("rate limit");
        },
      },
    },
  ])(
    "stops with a final rewrite error when saved arguments cannot be normalized ($label)",
    async ({ args }) => {
      const f = await setup(staticModel, custom, prompt);
      const { assistant, result } = bashExchange("echo test", "kept tool output");
      const [call] = assistant.content;
      assert(call?.type === "toolCall");
      Reflect.set(call, "arguments", args);
      const { answer } = await f.send([user("hello"), assistant, result]);
      expect(answer.stopReason).toBe("error");
      expect(answer.errorMessage).toBe(
        "Rewriting failed for router/auto: The rewrite rule failed (setup). Unable to prepare the conversation for rewriting.",
      );
      expect(isRetryableAssistantError(answer)).toBe(false);
      expect(isContextOverflow(answer)).toBe(false);
      expect(f.run).not.toHaveBeenCalled();
      expect(f.streamUpstream).not.toHaveBeenCalled();
    },
  );

  describe.each([
    { label: "built-in", rules: builtin, source: prompt },
    { label: "prompt only", rules: custom, source: prompt },
    {
      label: "replacement messages",
      rules: custom,
      source:
        "export default { rewrite({request}) { return { messages: request.context.messages }; } };",
    },
  ])("$label rule", ({ rules, source }) => {
    test.each(historyFields)("accepts in-memory %s", async (field) => {
      const f = await setup(staticModel, rules, source);
      const { answer } = await f.send(toolHistory(field, undefined));
      expect(answer).toMatchObject({ stopReason: "stop" });
      const assistant = checkHistory(f.streamUpstream.mock.lastCall?.[1].messages);
      expect(JSON.stringify(assistant)).not.toContain('"path"');
    });
    test("accepts ordinary JSON tool history", async () => {
      const f = await setup(staticModel, rules, source);
      const { answer } = await f.send(toolHistory("arguments", "kept"));
      expect(answer).toMatchObject({ stopReason: "stop" });
      expect(checkHistory(f.streamUpstream.mock.lastCall?.[1].messages).content).toMatchObject([
        { arguments: { query: "test", nested: { path: "kept" } } },
      ]);
    });
  });

  test("reports not-ready even when the auth poll is the only active timer", async () => {
    const probe = `import { createRouter } from './packages/pi-router/route.ts';
import { Result } from 'effect';

let provider;
const registry = {
  getProvider: () => provider,
  getRegisteredNativeProvider: () => provider,
  getError: () => undefined,
  getAvailable: () => [],
  registerProvider: (value) => { provider = value; },
  hasConfiguredAuth: () => false,
  refresh: async () => new Promise(() => {}),
};
const store = { listModels: () => Result.succeed([{ id: 'auto', enabled: true, routing_rule_kind: 'custom', rewrite_rules: [{}] }]) };
const route = createRouter({ store });
await route('auto', { reason: 'direct', model: { id: 'auto' }, thinkingLevel: 'off' }, {
  modelRegistry: registry,
  sessionManager: { getSessionId: () => 'test' },
}).catch((error) => console.log(error.message));
`;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", probe],
      { cwd: fileURLToPath(new URL("../../..", import.meta.url)), timeout: 5000 },
    );
    expect(stdout).toContain("Pi is not ready to send rewritten requests");
  }, 8000);

  test("normalizes sent data without modifying caller messages", async () => {
    const f = await setup(staticModel, custom, prompt);
    const messages = toolHistory("arguments", undefined);
    const before = structuredClone(messages);
    const { answer } = await f.send(messages);
    expect(answer).toMatchObject({ stopReason: "stop" });
    const sent = f.streamUpstream.mock.lastCall?.[1].messages;
    expect(sent?.[1]).toMatchObject({ content: [{ arguments: { query: "test", nested: {} } }] });
    expect(sent?.[1]).not.toHaveProperty("content.0.arguments.nested.path");
    expect(messages).toStrictEqual(before);
  });
});
