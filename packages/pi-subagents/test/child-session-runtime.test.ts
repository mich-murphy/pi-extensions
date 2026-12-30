import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionUIContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, test, vi } from "vitest";
import { childExtension } from "../child-extension.ts";
import { CHILD_RPC, RUN_ENTRY, TEXT, TOOL_NAMES } from "../contract.ts";
import type { ChildBootstrap } from "../contract.ts";
import scriptedProvider from "./fixtures/scripted-provider.ts";

const first: Model<"subagents-fixture"> = {
  id: "one",
  name: "Fixture",
  api: "subagents-fixture",
  provider: "fixture",
  baseUrl: "offline://subagents-fixture",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 40_000,
  maxTokens: 8096,
};
function nestedCaller(pi: ExtensionAPI) {
  pi.registerTool({
    name: "codemode",
    description: "Exercise a nested messaging call through Pi's tool hooks.",
    label: "Test nested call",
    parameters: Type.Object({ code: Type.String() }),
    async execute(_id, _args, _signal, _update, ctx) {
      const { result } = await ctx.executeTool(TOOL_NAMES.list, {});
      return { content: result.content, details: {} };
    },
  });
}

const cleanups: Array<() => Promise<void>> = [];
const afterTurn = async () => setImmediate();

async function open(config: Partial<ChildBootstrap> = {}, ui: Partial<ExtensionUIContext> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "subagents-sdk-child-"));
  cleanups.push(async () => rm(cwd, { recursive: true, force: true }));
  const sessionManager = SessionManager.inMemory(cwd);
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [scriptedProvider, childExtension, nestedCaller],
  });
  vi.stubEnv(
    CHILD_RPC.bootstrapEnv,
    JSON.stringify({
      version: 1,
      parentSession: "main",
      conversation: sessionManager.getSessionId(),
      run: "sdk-run",
      allowedCallableTools: [],
      askReply: false,
      ...config,
    }),
  );
  await resourceLoader.reload();
  vi.unstubAllEnvs();
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null,
    authPath: join(cwd, "auth.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager,
    settingsManager,
    resourceLoader,
    modelRuntime,
    model: first,
    tools: ["+codemode"],
  });
  const status = new Map<string, string | undefined>();
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      setStatus: (key, text) => {
        status.set(key, text);
      },
      ...ui,
    },
  });
  cleanups.push(async () => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
  });
  const prompt = async (text: string) => session.prompt(`sender\n${text}`);
  const command = async (name: string, payload: object) =>
    session.prompt(`/${name} ${JSON.stringify(payload)}`);
  const batch = async (value: ReadonlyArray<{ id: string; text: string }> = []) =>
    command(CHILD_RPC.batchCommand, { id: "batch", value });
  const outcomes = () =>
    sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === RUN_ENTRY ? [entry.data] : [],
      );
  return {
    status,
    prompt,
    command,
    batch,
    outcomes,
    branch: () => sessionManager.getBranch(),
    abort: async () => session.abort(),
  };
}

const replySchema = {
  type: "object",
  required: ["value"],
  properties: { value: { type: "number" } },
} as const;

const assistant = (entry: SessionEntry) =>
  entry.type === "message" && entry.message.role === "assistant";

describe("child extension through the Pi SDK", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const clean of cleanups.splice(0).toReversed()) {
      await clean();
    }
  });

  test("keeps a rejected initial batch out of the conversation; a valid batch appears after the first task", async () => {
    const p = await open();
    await p.batch([
      { id: "same", text: "rejected one" },
      { id: "same", text: "rejected two" },
    ]);
    expect(p.status.get(`${CHILD_RPC.batchCommand}:batch`)).toBe("refused");
    await p.prompt("not admitted");
    expect(JSON.stringify(p.branch())).not.toContain("not admitted");
    await p.batch([
      { id: "s1", text: "second" },
      { id: "s2", text: "third" },
    ]);
    await p.prompt("first");
    await afterTurn();
    expect(p.status.get(`${CHILD_RPC.batchCommand}:batch`)).toBe("ready");
    expect(JSON.stringify(p.branch())).toMatch(/sender\\nfirst.*second.*third/u);
    expect(p.outcomes()).toStrictEqual([
      { state: "started", run: "sdk-run" },
      {
        state: "ended",
        run: "sdk-run",
        outcome: {
          state: "answered",
          text: JSON.stringify({
            tools: ["bash", "codemode", "edit", "read", "step", "write"],
            results: [],
            userMessages: 3,
          }),
        },
      },
    ]);
  });

  test("tells the subagent how messages from other agents are marked", async () => {
    const p = await open();
    await p.batch();
    await p.prompt("task");
    await afterTurn();
    expect(JSON.stringify(p.branch())).toContain(TEXT.senderInstructions);
  });

  test("records the first answer and finally the reply in distinct parts", async () => {
    const p = await open({ askReply: true, replySchema });
    await p.batch();
    await p.prompt(JSON.stringify({ mode: "retry-reply" }));
    await afterTurn();
    expect(p.outcomes()).toMatchObject([
      { state: "started" },
      { state: "answered", outcome: { state: "answered" } },
      { state: "ended", outcome: { state: "answered", reply: { value: 84 } } },
    ]);
    expect(JSON.stringify(p.branch())).toContain(TEXT.askReply);
  });

  test("records an independently aborted provider turn without an answer", async () => {
    const p = await open();
    await p.batch();
    await p.prompt(JSON.stringify({ mode: "provider-abort" }));
    await afterTurn();
    expect(p.outcomes().at(-1)).toMatchObject({ state: "ended", outcome: { state: "stopped" } });
  });

  test.each([
    [undefined, TEXT.invalidChildRequest],
    [JSON.stringify({ error: "parent refused" }), "parent refused"],
    [JSON.stringify({ action: "send", answer: { sent: true } }), TEXT.invalidChildRequest],
  ])("a nested caller gets a refusal for UI response %s", async (response, error) => {
    const p = await open(
      { allowedCallableTools: [TOOL_NAMES.list] },
      {
        async input() {
          return response;
        },
      },
    );
    await p.batch();
    await p.prompt(JSON.stringify({ mode: "messaging", code: "list" }));
    await afterTurn();
    expect(JSON.stringify(p.branch())).toContain(error);
  });

  test("stopping the subagent cancels its open message call", async () => {
    const aborted: Array<boolean | undefined> = [];
    const p = await open(
      { allowedCallableTools: [TOOL_NAMES.list] },
      {
        async input(_title, _text, options) {
          p.abort().catch(() => undefined);
          await afterTurn();
          aborted.push(options?.signal?.aborted);
          return undefined;
        },
      },
    );
    await p.batch();
    await p.prompt(JSON.stringify({ mode: "messaging", code: "list" }));
    await afterTurn();
    expect(aborted).toStrictEqual([true]);
  });

  test("fails the run if the requested thinking level cannot be applied", async () => {
    const p = await open();
    await p.batch();
    await p.command(CHILD_RPC.modelCommand, {
      id: "unsupported",
      value: { provider: "fixture", model: "one", thinking: "high" },
    });
    await p.prompt("task requiring unavailable thinking");
    await afterTurn();
    expect(p.outcomes().at(-1)).toMatchObject({ outcome: { state: "failed" } });
    expect(JSON.stringify(p.outcomes().at(-1))).toContain("not high");
  });

  test("a child tool uses the matching response and takes a late steer in the next request", async () => {
    const p = await open(
      { allowedCallableTools: [TOOL_NAMES.list] },
      {
        async input() {
          await p.command(CHILD_RPC.messageCommand, { id: "late", text: "steered body" });
          await p.command(CHILD_RPC.modelCommand, {
            id: "change",
            value: { provider: "fixture", model: "two", thinking: "high" },
          });
          return JSON.stringify({ action: "list", answer: { agents: [] } });
        },
      },
    );
    await p.batch();
    await p.prompt(
      JSON.stringify({ mode: "steer", code: `return await tools.${TOOL_NAMES.list}({});` }),
    );
    await afterTurn();
    expect(p.branch().find(({ type }) => type === "custom_message")).toMatchObject({
      content: "steered body",
    });
    expect(p.branch().findLast((entry) => assistant(entry))).toMatchObject({
      message: { model: "two" },
    });
  });
});
