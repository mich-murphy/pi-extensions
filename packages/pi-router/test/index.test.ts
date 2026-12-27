import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import router from "../index.ts";
import { chose, decisionModel, fixture, staticModel } from "./router-fixture.ts";

const STATE_ENTRY = "pi.virtual-model-state";

async function startSession(models: ReadonlyArray<object>) {
  const setup = await fixture();
  const { directory, registry, runtime, store } = setup;

  for (const model of models) {
    assert(Result.isSuccess(await store.createModel(model)));
  }

  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: [router],
  });
  await resourceLoader.reload();

  const initial = registry.find("small", "one");
  assert(initial !== undefined);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model: initial,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    settingsManager,
  });
  onTestFinished(() => {
    session.dispose();
  });
  await session.bindExtensions({});

  async function select(id: string): Promise<void> {
    const model = registry.find("router", id);
    assert(model !== undefined);
    await session.setModel(model);
  }

  async function ask(text: string): Promise<string> {
    await session.prompt(text);
    const answer = session.messages.at(-1);
    assert(answer?.role === "assistant");

    return `${answer.provider}/${answer.model}`;
  }

  async function callTool(name: string, params: object): Promise<void> {
    session.setActiveToolsByName([name]);
    const tool = session.agent.state.tools.find((active) => active.name === name);
    assert(tool !== undefined);
    await tool.execute("call", params);
  }

  function lastUserEntry() {
    return session.sessionManager
      .getBranch()
      .findLast((entry) => entry.type === "message" && entry.message.role === "user");
  }

  function storedChoices(): ReadonlyArray<unknown> {
    return session.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom" && entry.customType === STATE_ENTRY ? [entry.data] : [],
      );
  }

  return { ...setup, ask, callTool, lastUserEntry, select, session, storedChoices };
}

describe("the extension in a Pi session", () => {
  test("offers enabled virtual models and routes them", async () => {
    const { ask, registry, select } = await startSession([
      { ...decisionModel, id: "decides" },
      { ...staticModel, id: "hidden", enabled: false },
    ]);
    await select("decides");

    await expect(ask("hello")).resolves.toBe("large/one");
    expect(registry.find("router", "hidden")).toBeUndefined();
  });

  test("keeps a separate choice for each branch of one session", async () => {
    const { ask, classify, lastUserEntry, select, session, storedChoices } = await startSession([
      { ...decisionModel, id: "decides" },
    ]);
    await select("decides");
    await ask("first");

    await expect(ask("second")).resolves.toBe("large/one");

    const sessionId = session.sessionManager.getSessionId();
    const firstBranchEnd = session.sessionManager.getLeafId();
    const second = lastUserEntry();
    assert(firstBranchEnd !== null);
    assert(second !== undefined);

    await session.navigateTree(second.id);
    classify.mockResolvedValue(chose("small/one"));

    await expect(ask("second")).resolves.toBe("small/one");
    expect(session.sessionManager.getSessionId()).toBe(sessionId);
    expect(storedChoices().at(-1)).toMatchObject({
      state: { decision: { candidateId: "small/one" } },
    });

    await session.navigateTree(firstBranchEnd);

    expect(storedChoices().at(-1)).toMatchObject({
      state: { decision: { candidateId: "large/one" } },
    });
  });

  test("adds the cost of decision calls to the session total", async () => {
    const { ask, classify, select, session } = await startSession([
      { ...decisionModel, id: "decides" },
    ]);
    classify.mockResolvedValue({
      ...chose("large/one"),
      usage: {
        input: 100,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 101,
        cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
      },
    });
    await select("decides");
    await ask("one");
    await ask("two");

    expect(session.getSessionStats().cost).toBe(0.5);
  });

  test("applies changes made with the tools without a reload", async () => {
    const { ask, callTool, registry, select } = await startSession([
      { ...staticModel, id: "first" },
    ]);
    await callTool("router__models_create", { ...staticModel, id: "made" });
    await select("made");

    await expect(ask("one")).resolves.toBe("small/one");

    await callTool("router__models_upsert", {
      ...staticModel,
      id: "made",
      name: "made",
      routing_rule_config: { modelId: "large/one" },
    });

    await expect(ask("two")).resolves.toBe("large/one");

    await callTool("router__models_delete", { name: "first" });

    expect(registry.find("router", "first")).toBeUndefined();
    expect(registry.find("router", "made")).toBeDefined();
  });

  test("offers a model from another session once /router opens", async () => {
    const { registry, session, store } = await startSession([]);
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => {
      write.mockRestore();
    });
    assert(Result.isSuccess(await store.createModel({ ...staticModel, id: "theirs" })));

    expect(registry.find("router", "theirs")).toBeUndefined();

    await session.prompt("/router");

    expect(registry.find("router", "theirs")).toBeDefined();
  });

  test("drops a model that another session deleted when Pi reloads", async () => {
    const { registry, session, store } = await startSession([
      { ...staticModel, id: "kept" },
      { ...staticModel, id: "gone" },
    ]);
    assert(Result.isSuccess(await store.deleteModel("gone")));
    await session.reload();

    expect(registry.find("router", "gone")).toBeUndefined();
    expect(registry.find("router", "kept")).toBeDefined();
  });

  test("lists virtual models with /router when there is no UI", async () => {
    const { session } = await startSession([{ ...staticModel, id: "first" }]);
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    onTestFinished(() => {
      write.mockRestore();
    });
    await session.prompt("/router");

    expect(write.mock.calls.flat().join("")).toContain("first: Static");
  });

  test("reports a refused change as a tool error with the fields to fix", async () => {
    const { callTool } = await startSession([]);

    await expect(
      callTool("router__models_create", {
        ...staticModel,
        routing_rule_config: { modelId: "no/model" },
      }),
    ).rejects.toThrow(/invalid_routing_rule_config.*modelId/u);
  });
});
