import { createHash } from "node:crypto";
import { Result } from "effect";
import { assert, describe, expect, test, vi } from "vitest";
import { operations } from "../operations.ts";
import type { OperationName } from "../operations.ts";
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

async function setup() {
  const router = await fixture();
  const context = { store: router.store, registry: router.registry, runRule: router.run };

  async function call(name: OperationName, params: unknown = {}) {
    const result = await operations[name](params, context);
    assert(Result.isSuccess(result), JSON.stringify(result));

    return result.success;
  }

  async function refuse(name: OperationName, params: unknown = {}) {
    const result = await operations[name](params, context);
    assert(Result.isFailure(result));

    return result.failure;
  }

  return { ...router, call, refuse };
}

describe("routing rules", () => {
  test("publishing activates a new version and keeps the old one readable", async () => {
    const { call } = await setup();
    await call("routingRules.publish", draft(SMALL));

    await expect(call("routingRules.publish", draft(LARGE))).resolves.toMatchObject({
      rule: { version: 2, source_sha256: createHash("sha256").update(LARGE).digest("hex") },
    });
    await expect(call("routingRules.list")).resolves.toMatchObject({
      rules: [{ rule_id: "my-rule", version: 2 }],
    });
    await expect(call("routingRules.read", { ruleId: "my-rule" })).resolves.toMatchObject({
      rule: { version: 2, source: LARGE },
    });
    await expect(
      call("routingRules.versions.read", { ruleId: "my-rule", version: 1 }),
    ).resolves.toMatchObject({ version: { version: 1, source: SMALL, active_at: null } });
  });

  test("versions are listed newest first, without source, with one active", async () => {
    const { call } = await setup();
    await call("routingRules.publish", draft(SMALL));
    await call("routingRules.publish", draft(LARGE));
    const listed = await call("routingRules.versions.list", { ruleId: "my-rule" });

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
    await call("routingRules.publish", draft(`throw new Error("ran");`));

    expect(run).not.toHaveBeenCalled();
  });

  test("a version that doesn't fit a disabled virtual model changes nothing", async () => {
    const { call, refuse } = await setup();
    await call("routingRules.publish", draft(SMALL));
    await call("models.create", { ...customModel, enabled: false });

    await expect(refuse("routingRules.publish", draft(LARGE, oneNumber))).resolves.toMatchObject({
      status: 409,
      error: "routing_rule_config_incompatible",
      referencing_profiles: [{ profileId: "auto", fields: [{ field: "limit" }] }],
    });
    await expect(call("routingRules.read", { ruleId: "my-rule" })).resolves.toMatchObject({
      rule: { version: 1 },
    });
  });

  test("a rule can be revoked only when no enabled virtual model uses it", async () => {
    const { call, refuse } = await setup();
    await call("routingRules.publish", draft(SMALL));
    await call("models.create", customModel);

    await expect(refuse("routingRules.revoke", { ruleId: "my-rule" })).resolves.toMatchObject({
      status: 409,
      error: "routing_rule_in_use",
      referencing_profiles: ["auto"],
    });

    await call("models.upsert", { ...customModel, name: "auto", enabled: false });

    await expect(call("routingRules.revoke", { ruleId: "my-rule" })).resolves.toStrictEqual({
      ok: true,
    });
    await expect(refuse("routingRules.revoke", { ruleId: "my-rule" })).resolves.toMatchObject({
      status: 404,
    });
  });

  test("the built-in rules come with their source and settings", async () => {
    const { call } = await setup();
    const listed = await call("routingRules.builtins.list");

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
      call("routingRules.test", {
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
    await call("models.create", staticModel);

    await expect(refuse("models.create", decisionModel)).resolves.toMatchObject({
      status: 409,
      error: "model_exists",
    });
    await expect(
      call("models.upsert", { ...staticModel, name: "auto", id: "renamed" }),
    ).resolves.toMatchObject({ profile: { id: "renamed" } });
    await expect(refuse("models.delete", { name: "auto" })).resolves.toMatchObject({ status: 404 });
    await expect(call("models.delete", { name: "renamed" })).resolves.toStrictEqual({ ok: true });
  });

  test("settings that don't fit are refused with the fields to fix", async () => {
    const { refuse } = await setup();

    await expect(
      refuse("models.create", { ...staticModel, routing_rule_config: { modelId: "no/model" } }),
    ).resolves.toMatchObject({
      status: 400,
      error: "invalid_routing_rule_config",
      fields: [{ field: "modelId" }],
    });
  });

  test("the list says which models can serve a request now", async () => {
    const { call, removeProvider } = await setup();
    await call("models.create", staticModel);
    await call("models.create", { ...decisionModel, id: "decides" });
    await removeProvider("small");
    const listed = await call("models.list");
    assert("profiles" in listed);
    const available = new Map(listed.profiles.map((model) => [model.id, model.available]));

    expect(available.get("auto")).toBe(false);
    expect(available.get("decides")).toBe(true);
    expect(available.get("large/one")).toBe(true);
    expect(available.get("judge/jev")).toBe(true);
    expect(available.has("router/auto")).toBe(false);
  });
});

async function availabilityOfAuto({ call }: Awaited<ReturnType<typeof setup>>) {
  const listed = await call("models.list");
  assert("profiles" in listed);

  return listed.profiles.find(({ id }) => id === "auto")?.available;
}

describe("availability of a custom virtual model", () => {
  test("needs its rule", async () => {
    const router = await setup();
    await router.call("routingRules.publish", draft(SMALL));
    await router.call("models.create", { ...customModel, enabled: false });

    await expect(availabilityOfAuto(router)).resolves.toBe(true);

    await router.call("routingRules.revoke", { ruleId: "my-rule" });

    await expect(availabilityOfAuto(router)).resolves.toBe(false);
  });

  test("needs a language model", async () => {
    const router = await setup();
    await router.call("routingRules.publish", draft(SMALL));
    await router.call("models.create", customModel);
    vi.spyOn(router.registry, "getAvailable").mockReturnValue([]);

    await expect(availabilityOfAuto(router)).resolves.toBe(false);
  });
});

describe("parameters", () => {
  test.each<[OperationName, object, string]>([
    ["routingRules.read", {}, "ruleId"],
    ["routingRules.versions.read", { ruleId: "my-rule", version: "1" }, "version"],
    ["models.delete", { name: "auto", force: true }, "force"],
  ])("%s refuses malformed parameters", async (name, params, field) => {
    const { refuse } = await setup();

    await expect(refuse(name, params)).resolves.toMatchObject({ status: 400, fields: [{ field }] });
  });
});
