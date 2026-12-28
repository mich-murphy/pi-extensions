import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";
import { modelCandidates } from "../candidates.ts";
import { STAND_IN_MODEL } from "../contract.ts";

function model(provider: string, id: string): Model<Api> {
  return {
    id,
    name: `Name of ${id}`,
    api: "anthropic-messages",
    provider,
    baseUrl: "https://example.test",
    headers: { authorization: "secret" },
    reasoning: true,
    input: ["text", "image"],
    cost: {
      input: 1,
      output: 2,
      cacheRead: 3,
      cacheWrite: 4,
      tiers: [{ input: 9, output: 9, cacheRead: 9, cacheWrite: 9, inputTokensAbove: 5 }],
    },
    contextWindow: 200_000,
    maxTokens: 64_000,
  };
}

describe("modelCandidates", () => {
  test("hides router stand-ins even though they use a physical transport API", () => {
    const models = [
      {
        ...model("router-rewrite", "auto/low/provider/model"),
        api: "router-rewrite",
        [STAND_IN_MODEL]: true,
      },
      model("router", "physical"),
      model("provider", "model"),
    ];
    expect(modelCandidates(models).map(({ routeId }) => routeId)).toStrictEqual([
      "router/physical",
      "provider/model",
    ]);
  });
  test("accepts a physical model that shares the virtual provider's ID", () => {
    expect(
      modelCandidates([model("router", "physical")]).map(({ routeId }) => routeId),
    ).toStrictEqual(["router/physical"]);
  });

  test("copies the documented fields and nothing else", () => {
    expect(modelCandidates([model("anthropic", "opus")])).toStrictEqual([
      {
        id: "anthropic/opus",
        routeId: "anthropic/opus",
        providerId: "anthropic",
        upstreamModel: "opus",
        billing: "byok",
        api: "anthropic-messages",
        name: "Name of opus",
        reasoning: true,
        input: ["text", "image"],
        supportsImages: true,
        supportsReasoning: true,
        contextWindow: 200_000,
        maxTokens: 64_000,
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
  });

  test("reports a text-only model without thinking", () => {
    const plain = { ...model("p", "m"), reasoning: false, input: ["text" as const] };

    expect(modelCandidates([plain])).toMatchObject([
      { supportsImages: false, supportsReasoning: false },
    ]);
  });

  test("bills Radius models in credits and all others to the user's own account", () => {
    const billing = modelCandidates([model("radius", "a"), model("openai", "a")]).map(
      (candidate) => candidate.billing,
    );

    expect(billing).toStrictEqual(["credits", "byok"]);
  });

  test("keeps IDs apart when a slash makes two route IDs equal", () => {
    const candidates = modelCandidates([model("a/b", "c"), model("a", "b/c")]);

    expect(candidates.map(({ routeId }) => routeId)).toStrictEqual(["a/b/c", "a/b/c"]);
    expect(new Set(candidates.map(({ id }) => id)).size).toBe(2);
  });

  test("lists a repeated model once and keeps Pi's order", () => {
    const listed = [model("b", "1"), model("a", "1"), model("b", "1")];

    expect(modelCandidates(listed).map(({ id }) => id)).toStrictEqual(["b/1", "a/1"]);
  });

  test("leaves out a virtual model registered in Pi, and gives every catalog model its own ID", async () => {
    const runtime = await ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });

    const physical = new ModelRegistry(runtime).getAll().length;

    runtime.registerVirtualModel({
      provider: "router",
      id: "auto",
      name: "Auto",
      route: () => {
        throw new Error("not routed here");
      },
    });

    const all = new ModelRegistry(runtime).getAll();
    const candidates = modelCandidates(all);

    expect(all).toHaveLength(physical + 1);
    expect(candidates).toHaveLength(physical);
    expect(candidates.some(({ routeId }) => routeId === "router/auto")).toBe(false);
  });
});
