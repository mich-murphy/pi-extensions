import { validateToolArguments } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from "@earendil-works/pi-coding-agent";
import { Result, Schema } from "effect";
import { assert, describe, expect, onTestFinished, test, vi } from "vitest";
import { listModels } from "../operations.ts";
import { registerTools } from "../tools.ts";
import {
  choosing,
  customModel,
  decisionModel,
  draft,
  fixture,
  staticModel,
} from "./router-fixture.ts";

const SMALL = choosing("small/one");
const LARGE = choosing("large/one");
const oneNumber = [{ key: "limit", label: "Limit", kind: "number" }];

const toJson = Schema.decodeUnknownSync(Schema.JsonObject);
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));

async function setup() {
  const router = await fixture();
  const { directory, registry, runtime } = router;
  const context = { store: router.store, registry, runRule: router.run };
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    extensionFactories: [
      (pi) => {
        registerTools(pi, { contextFor: () => context, modelsChanged: () => undefined });
      },
    ],
  });
  await resourceLoader.reload();
  const model = registry.find("small", "one");
  assert(model !== undefined);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    model,
    modelRuntime: runtime,
    resourceLoader,
    sessionManager: SessionManager.inMemory(directory),
    settingsManager,
  });
  onTestFinished(() => {
    session.dispose();
  });

  async function invoke(name: string, params: object = {}) {
    const fullName = `router__${name}`;
    session.setActiveToolsByName([fullName]);
    const tool = session.agent.state.tools.find((active) => active.name === fullName);
    assert(tool !== undefined);
    const checked = toJson(
      validateToolArguments(tool, {
        type: "toolCall",
        id: "1",
        name: fullName,
        arguments: parseJson(JSON.stringify(params)),
      }),
    );
    const { content } = await tool.execute("1", checked);

    return content.map((block) => (block.type === "text" ? block.text : "")).join("");
  }

  async function call(name: string, params?: object) {
    return parseJson(await invoke(name, params));
  }

  async function refuse(name: string, params?: object) {
    const refusal = await invoke(name, params).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert(refusal instanceof Error);

    return parseJson(refusal.message);
  }

  function available() {
    const listed = listModels(context);
    assert(Result.isSuccess(listed));

    return new Map(listed.success.map(({ id, available: usable }) => [id, usable]));
  }

  return { ...router, available, call, invoke, refuse, session };
}

describe("routing rules", () => {
  test("publishing activates a new version and keeps the old one readable", async () => {
    const { call } = await setup();
    await call("routing_rules_publish", draft(SMALL));

    await expect(call("routing_rules_publish", draft(LARGE))).resolves.toMatchObject({
      rule: { version: 2, active_at: "2026-01-01T00:00:00.000Z" },
    });
    await expect(call("routing_rules_list")).resolves.toMatchObject({
      rules: [{ rule_id: "my-rule", version: 2 }],
    });
    await expect(call("routing_rules_read", { ruleId: "my-rule" })).resolves.toMatchObject({
      rule: { version: 2, source: LARGE },
    });
    await expect(
      call("routing_rules_versions_read", { ruleId: "my-rule", version: 1 }),
    ).resolves.toMatchObject({ version: { version: 1, source: SMALL, active_at: null } });
  });

  test("versions are listed newest first, without source, with one active", async () => {
    const { call } = await setup();
    await call("routing_rules_publish", draft(SMALL));
    await call("routing_rules_publish", draft(LARGE));
    const listed = await call("routing_rules_versions_list", { ruleId: "my-rule" });

    expect(listed).toMatchObject({
      versions: [
        { version: 2, active: true },
        { version: 1, active: false },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain("export default");
  });

  test("publishing doesn't run the source", async () => {
    const { call, run } = await setup();
    await call("routing_rules_publish", draft(`throw new Error("ran");`));

    expect(run).not.toHaveBeenCalled();
  });

  test("a version that doesn't fit a disabled virtual model changes nothing", async () => {
    const { call, refuse } = await setup();
    await call("routing_rules_publish", draft(SMALL));
    await call("models_create", { ...customModel, enabled: false });

    await expect(refuse("routing_rules_publish", draft(LARGE, oneNumber))).resolves.toMatchObject({
      status: 409,
      error: "routing_rule_config_incompatible",
      referencing_profiles: [{ profileId: "auto", fields: [{ field: "limit" }] }],
    });
    await expect(call("routing_rules_read", { ruleId: "my-rule" })).resolves.toMatchObject({
      rule: { version: 1 },
    });
  });

  test("a rule can be revoked only when no enabled virtual model uses it", async () => {
    const { call, refuse } = await setup();
    await call("routing_rules_publish", draft(SMALL));
    await call("models_create", customModel);

    await expect(refuse("routing_rules_revoke", { ruleId: "my-rule" })).resolves.toMatchObject({
      status: 409,
      error: "routing_rule_in_use",
      referencing_profiles: ["auto"],
    });

    await call("models_upsert", { ...customModel, name: "auto", enabled: false });

    await expect(call("routing_rules_revoke", { ruleId: "my-rule" })).resolves.toStrictEqual({
      ok: true,
    });
    await expect(refuse("routing_rules_revoke", { ruleId: "my-rule" })).resolves.toMatchObject({
      status: 404,
    });
  });

  test("the built-in rules come with their source and settings", async () => {
    const { call } = await setup();
    const listed = await call("routing_rules_builtins_list");

    expect(listed).toMatchObject({
      rules: [
        {
          rule_id: "select_fixed_model",
          name: "Static",
          config_schema: { version: 1, fields: [{ key: "modelId" }] },
        },
        {
          rule_id: "classify_route",
          name: "Decision",
          config_schema: { version: 1, fields: [{ key: "classifierModel" }, { key: "routes" }] },
        },
      ],
    });
    expect(JSON.stringify(listed)).toContain("export function chooseStatic");
    expect(JSON.stringify(listed)).toContain("export async function decideRoute");
  });

  test("a draft can be tested", async () => {
    const { call } = await setup();

    await expect(
      call("routing_rules_test", {
        source: LARGE,
        config_schema: { version: 1, fields: [] },
        config: {},
      }),
    ).resolves.toMatchObject({ ok: true, decision: { routeId: "large/one" } });
  });
});

describe("virtual models", () => {
  test("creating never overwrites, and upserting can rename", async () => {
    const { call, refuse } = await setup();
    await call("models_create", staticModel);

    await expect(refuse("models_create", decisionModel)).resolves.toMatchObject({
      status: 409,
      error: "model_exists",
    });
    await expect(
      call("models_upsert", { ...staticModel, name: "auto", id: "renamed" }),
    ).resolves.toMatchObject({ profile: { id: "renamed" } });
    await expect(refuse("models_delete", { name: "auto" })).resolves.toMatchObject({ status: 404 });
    await expect(call("models_delete", { name: "renamed" })).resolves.toStrictEqual({ ok: true });
  });

  test("the list says which models can serve a request now", async () => {
    const { available, call, invoke, removeProvider } = await setup();
    await call("models_create", staticModel);
    await call("models_create", { ...decisionModel, id: "decides" });
    await removeProvider("small");
    const listed = available();

    expect(listed.get("auto")).toBe(false);
    expect(listed.get("decides")).toBe(true);
    expect(listed.get("large/one")).toBe(true);
    expect(listed.get("judge/jev")).toBe(true);
    expect(listed.has("router/auto")).toBe(false);
    await expect(invoke("models_list")).resolves.toContain('"id": "decides"');
  });
});

describe("availability of a custom virtual model", () => {
  test("needs its rule", async () => {
    const router = await setup();
    await router.call("routing_rules_publish", draft(SMALL));
    await router.call("models_create", { ...customModel, enabled: false });

    expect(router.available().get("auto")).toBe(true);

    await router.call("routing_rules_revoke", { ruleId: "my-rule" });

    expect(router.available().get("auto")).toBe(false);
  });

  test("needs a language model", async () => {
    const router = await setup();
    await router.call("routing_rules_publish", draft(SMALL));
    await router.call("models_create", customModel);
    vi.spyOn(router.registry, "getAvailable").mockReturnValue([]);

    expect(router.available().get("auto")).toBe(false);
  });
});

describe("parameters", () => {
  test.each([
    ["routing_rules_read", {}, "ruleId"],
    ["routing_rules_read", { ruleId: "" }, "ruleId"],
    ["routing_rules_versions_read", { ruleId: "my-rule", version: "x" }, "version"],
    ["routing_rules_revoke", { ruleId: "my-rule", force: true }, "force"],
    ["models_list", { all: true }, "all"],
    ["models_delete", { name: "auto", force: true }, "force"],
  ])("%s refuses malformed parameters: %j", async (name, params, field) => {
    const { invoke } = await setup();

    await expect(invoke(name, params)).rejects.toThrow(`- ${field}: `);
  });

  test("nested settings that Pi can't check keep the documented error", async () => {
    const { refuse } = await setup();

    await expect(
      refuse("routing_rules_publish", { ...draft(SMALL), config_schema: { version: 2 } }),
    ).resolves.toMatchObject({ status: 400, error: "invalid_request" });
  });
});

describe("tool hints", () => {
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const adds = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
  const replaces = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };
  const deletes = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

  test("say which tools replace live behaviour or choose an outside provider", async () => {
    const { session } = await setup();
    const hints = session
      .getAllTools()
      .filter(({ name }) => name.startsWith("router__"))
      .map(({ name, annotations }) => [name, annotations]);

    expect(Object.fromEntries(hints)).toStrictEqual({
      router__routing_rules_list: readOnly,
      router__routing_rules_read: readOnly,
      router__routing_rules_versions_list: readOnly,
      router__routing_rules_versions_read: readOnly,
      router__routing_rules_builtins_list: readOnly,
      router__routing_rules_test: readOnly,
      router__routing_rules_publish: replaces,
      router__routing_rules_revoke: deletes,
      router__models_list: readOnly,
      router__models_create: adds,
      router__models_upsert: replaces,
      router__models_delete: deletes,
    });
  });

  test.each([
    ["routing_rules_publish", "read the active source before replacing it"],
    ["routing_rules_publish", "Confirm the intended effect with the user first"],
    ["routing_rules_revoke", "Confirm with the user unless they explicitly asked"],
    ["models_upsert", "Read the current models with models_list before changing one"],
    ["models_delete", "Confirm with the user unless they explicitly asked"],
  ])("%s tells the agent to %s", async (name, guidance) => {
    const { session } = await setup();
    const tool = session.getAllTools().find((listed) => listed.name === `router__${name}`);

    expect(tool?.description).toContain(guidance);
  });
});
