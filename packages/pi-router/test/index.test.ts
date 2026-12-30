import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import router from "../index.ts";
import { chose, decisionModel, fixture, staticModel } from "./router-fixture.ts";

const STATE_ENTRY = "pi.virtual-model-state";

async function startSession(
  models: ReadonlyArray<object>,
  options: {
    readonly extensions?: ReadonlyArray<ExtensionFactory>;
    readonly parentSession?: string;
    readonly settings?: object;
    readonly smallContextWindow?: number;
  } = {},
) {
  const { extensions = [], parentSession, settings = {}, ...fixtureOptions } = options;
  const setup = await fixture(fixtureOptions);
  const { directory, registry, runtime, store } = setup;
  runtime.unregisterVirtualModel("router", "auto");

  for (const model of models) {
    assert(Result.isSuccess(await store.createModel(model)));
  }

  writeFileSync(join(directory, "settings.json"), JSON.stringify(settings));
  vi.stubEnv("PI_CODING_AGENT_DIR", directory);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: [router, ...extensions],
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
    sessionManager: SessionManager.inMemory(
      directory,
      parentSession === undefined ? {} : { parentSession },
    ),
    settingsManager,
  });
  onTestFinished(() => {
    session.dispose();
  });
  session.setScopedModels(
    registry
      .getAll()
      .filter(({ provider }) => ["small", "router"].includes(provider))
      .map((model) => ({ model })),
  );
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

  async function summaryProviders(): Promise<ReadonlySet<string>> {
    const sent = vi.spyOn(runtime, "streamSimple");
    await session.compact();

    return new Set(sent.mock.calls.map(([{ provider }]) => provider));
  }

  return {
    ...setup,
    ask,
    callTool,
    lastUserEntry,
    select,
    session,
    storedChoices,
    summaryProviders,
  };
}

function watchStderr() {
  const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  onTestFinished(() => {
    write.mockRestore();
  });

  return () => write.mock.calls.flat().join("");
}

const addsHiddenNote: ExtensionFactory = (pi) => {
  pi.on("before_agent_start", () => ({
    message: { customType: "note", content: "A HIDDEN NOTE", display: false },
  }));
};

describe("messages from other extensions", () => {
  test("don't stand in for the user's message", async () => {
    const { ask, classify, select } = await startSession([{ ...decisionModel, id: "decides" }], {
      extensions: [addsHiddenNote],
    });
    await select("decides");
    await ask("my question");

    expect(classify.mock.calls[0]?.[1].state).toMatchObject({
      recentMessages: [
        { role: "user", text: "my question" },
        { role: "context", text: "A HIDDEN NOTE" },
      ],
    });
  });

  test("don't start a new choice", async () => {
    const { ask, classify, select, session } = await startSession([
      { ...decisionModel, id: "decides" },
    ]);
    await select("decides");
    await ask("my question");
    classify.mockResolvedValue(chose("small/one"));
    await session.sendCustomMessage(
      { customType: "note", content: "go on", display: true },
      { triggerTurn: true },
    );

    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", provider: "large" });
    expect(classify).toHaveBeenCalledOnce();
  });
});

describe("long sessions", () => {
  test("are compacted to fit the chosen route", async () => {
    const { ask, classify, select, session } = await startSession(
      [{ ...decisionModel, id: "decides" }],
      { smallContextWindow: 40_000 },
    );
    classify.mockResolvedValue(chose("small/one"));
    await select("decides");
    await ask("x".repeat(80_000));
    await ask("x".repeat(80_000));

    await expect(ask("quick question")).resolves.toBe("small/one");
    expect(session.sessionManager.getBranch().map(({ type }) => type)).toContain("compaction");
  });

  test("aren't compacted when routing fails", async () => {
    const { ask, removeProvider, select, session } = await startSession([
      { ...staticModel, id: "fixed" },
    ]);
    const events: Array<string> = [];
    session.subscribe(({ type }) => {
      events.push(type);
    });
    await select("fixed");
    await ask("x".repeat(80_000));
    await ask("x".repeat(80_000));
    await removeProvider("small");

    await expect(ask("quick question")).resolves.toBe("router/fixed");
    expect(session.messages.at(-1)).toMatchObject({ stopReason: "error" });
    expect(events).not.toContain("compaction_start");
  });

  test("aren't compacted when routing fails for a model chosen by cycling", async () => {
    const { ask, removeProvider, session } = await startSession([{ ...staticModel, id: "fixed" }]);
    const events: Array<string> = [];
    session.subscribe(({ type }) => {
      events.push(type);
    });
    await session.cycleModel();
    expect(session.model).toMatchObject({ provider: "router", id: "fixed" });
    await ask("x".repeat(80_000));
    await ask("x".repeat(80_000));
    await removeProvider("small");

    await expect(ask("quick question")).resolves.toBe("router/fixed");
    expect(events).not.toContain("compaction_start");
  });

  test("aren't compacted when routing fails for a message larger than any model's window", async () => {
    const { ask, removeProvider, select, session } = await startSession([
      { ...staticModel, id: "fixed" },
    ]);
    const events: Array<string> = [];
    session.subscribe(({ type }) => {
      events.push(type);
    });
    await select("fixed");
    await ask("quick question");
    await removeProvider("small");

    await expect(ask("x".repeat(1_000_000))).resolves.toBe("router/fixed");
    expect(events).not.toContain("compaction_start");
  });

  test("count the reserve set for the virtual model only when choosing who summarizes", async () => {
    const { ask, classify, select, summaryProviders } = await startSession(
      [{ ...decisionModel, id: "decides" }],
      {
        smallContextWindow: 100_000,
        settings: {
          compaction: { modelOverrides: { "router/decides": { reserveTokens: 99_999 } } },
        },
      },
    );
    classify.mockResolvedValue(chose("small/one"));
    await select("decides");
    await ask("x".repeat(80_000));

    await expect(ask("x".repeat(80_000))).resolves.toBe("small/one");
    await expect(summaryProviders()).resolves.toStrictEqual(new Set(["large"]));
  });
});

describe("a change of rule", () => {
  test("doesn't register the virtual model again", async () => {
    const { callTool, registry } = await startSession([{ ...staticModel, id: "made" }], {
      smallContextWindow: 50_000,
    });
    const before = registry.find("router", "made");
    await callTool("router__models_upsert", { ...decisionModel, id: "made", name: "made" });

    expect(before).toBeDefined();
    expect(registry.find("router", "made")).toBe(before);
  });
});

describe("sessions with automatic compaction turned off", () => {
  test("ignore the reserve", async () => {
    const { ask, classify, select, summaryProviders } = await startSession(
      [{ ...decisionModel, id: "decides" }],
      {
        smallContextWindow: 100_000,
        settings: { compaction: { enabled: false, reserveTokens: 99_999 } },
      },
    );
    classify.mockResolvedValue(chose("small/one"));
    await select("decides");
    await ask("x".repeat(80_000));
    await ask("x".repeat(80_000));

    await expect(summaryProviders()).resolves.toStrictEqual(new Set(["small"]));
  });
});

describe("warnings", () => {
  const usesRouterByDefault = { defaultProvider: "router", defaultModel: "auto" };

  test("name the model in use when the default virtual model is missing", async () => {
    const written = watchStderr();
    await startSession([], { settings: usesRouterByDefault });

    expect(written()).toBe(
      "Router: Your default model router/auto isn't available. Pi is using small/one.\n",
    );
  });

  test("explain a damaged settings file", async () => {
    const written = watchStderr();
    const { path, session } = await startSession([]);
    writeFileSync(path, "{");
    await session.reload();

    expect(written()).toContain("is damaged: it isn't valid JSON");
  });

  test("stay off the terminal in a subagent's session", async () => {
    const written = watchStderr();
    const { isRaw } = process.stdin;
    onTestFinished(() => {
      process.stdin.isRaw = isRaw;
    });
    process.stdin.isRaw = true;
    await startSession([], { settings: usesRouterByDefault, parentSession: "/parent.jsonl" });

    expect(written()).toBe("");
  });

  test("reach the terminal in a forked session without a screen", async () => {
    const written = watchStderr();
    await startSession([], { settings: usesRouterByDefault, parentSession: "/parent.jsonl" });

    expect(written()).toContain("isn't available");
  });

  test("stay silent when nothing is wrong", async () => {
    const written = watchStderr();
    const { ask, select } = await startSession([{ ...decisionModel, id: "auto" }], {
      settings: usesRouterByDefault,
    });
    await select("auto");
    await ask("one");

    expect(written()).toBe("");
  });

  test("report a failing decision model once per session", async () => {
    const written = watchStderr();
    const { ask, classify, select } = await startSession([{ ...decisionModel, id: "decides" }]);
    classify.mockRejectedValue(new Error("judge is down"));
    await select("decides");
    await ask("one");
    await ask("two");

    expect(classify).toHaveBeenCalledTimes(2);
    expect(written().match(/judge is down/gu)).toHaveLength(1);
  });
});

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

  test("offers fewer thinking levels once the maximum is lowered", async () => {
    const { callTool, registry } = await startSession([{ ...staticModel, id: "made" }]);

    expect(registry.find("router", "made")?.thinkingLevelMap).toMatchObject({ high: "high" });

    await callTool("router__models_upsert", {
      ...staticModel,
      id: "made",
      name: "made",
      max_thinking_level: "low",
    });

    expect(registry.find("router", "made")?.thinkingLevelMap).toMatchObject({
      low: "low",
      high: null,
    });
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

  test("preserves another extension's router model on startup and reload", async () => {
    const { registry, session } = await startSession([{ ...staticModel, id: "ours" }], {
      extensions: [
        (pi) => {
          pi.registerVirtualModel({
            provider: "router",
            id: "other",
            name: "Other extension's model",
            route: () => {
              throw new Error("This test does not route other models");
            },
          });
        },
      ],
    });
    const beforeReload = registry.find("router", "other");
    await session.reload();

    expect(registry.find("router", "ours")).toBeDefined();
    expect(beforeReload).toBeDefined();
    expect(registry.find("router", "other")).toBeDefined();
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
