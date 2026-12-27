import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { registerRouterCommand } from "./command.ts";
import { thinkingCaps } from "./contract.ts";
import type { VirtualModel } from "./contract.ts";
import { catalogOf, createRouter } from "./route.ts";
import { runRule } from "./sandbox.ts";
import { openRouterStore } from "./store.ts";
import { registerTools } from "./tools.ts";
import type { OperationHost } from "./tools.ts";

const PROVIDER = "router";

const now = () => Date.now();

function offeredLevels(cap: VirtualModel["max_thinking_level"]) {
  const capped = cap === null ? thinkingCaps : thinkingCaps.slice(0, thinkingCaps.indexOf(cap) + 1);

  return ["off" as const, ...capped];
}

export default function router(
  pi: Pick<
    ExtensionAPI,
    | "appendUsage"
    | "on"
    | "registerCommand"
    | "registerTool"
    | "registerVirtualModel"
    | "unregisterVirtualModel"
  >,
): void {
  const path = join(getAgentDir(), "pi-router.json");

  const saved = openRouterStore({
    path,
    now,
    catalog: () => ({ languageModels: new Set(), decisionModels: new Set() }),
  });

  const route = createRouter({
    store: saved,
    runRule,
    now,
    recordUsage: (record) => {
      pi.appendUsage(record);
    },
  });
  const registered = new Map<string, VirtualModel["max_thinking_level"] | undefined>();

  function syncVirtualModels(): string | undefined {
    const models = saved.listModels();

    if (Result.isFailure(models)) {
      return "message" in models.failure ? models.failure.message : models.failure.error;
    }

    const enabled = models.success.filter((model) => model.enabled);

    for (const id of registered.keys()) {
      if (!enabled.some((model) => model.id === id)) {
        pi.unregisterVirtualModel(PROVIDER, id);
        registered.delete(id);
      }
    }

    for (const { id, max_thinking_level: cap } of enabled) {
      if (registered.get(id) !== cap) {
        pi.registerVirtualModel({
          provider: PROVIDER,
          id,
          name: id,
          thinkingLevels: offeredLevels(cap),
          route: async (request, ctx) => route(id, request, ctx),
        });
        registered.set(id, cap);
      }
    }

    return undefined;
  }

  const host: OperationHost = {
    contextFor: ({ modelRegistry }) => {
      syncVirtualModels();

      return {
        store: openRouterStore({ path, now, catalog: () => catalogOf(modelRegistry) }),
        registry: modelRegistry,
        runRule,
      };
    },
    modelsChanged: syncVirtualModels,
  };

  syncVirtualModels();
  registerTools(pi, host);
  registerRouterCommand(pi, host);

  function adoptModelsKeptByReload({ modelRegistry }: Pick<ExtensionContext, "modelRegistry">) {
    for (const { provider, id } of modelRegistry.getAll()) {
      if (provider === PROVIDER && !registered.has(id)) {
        registered.set(id, undefined);
      }
    }
  }

  pi.on("session_start", (_event, ctx) => {
    adoptModelsKeptByReload(ctx);
    const problem = syncVirtualModels();

    if (problem !== undefined) {
      ctx.ui.notify(`Router: ${problem}`, "error");
    }
  });
}
