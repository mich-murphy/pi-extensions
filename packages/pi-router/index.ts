import { join } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { Result } from "effect";
import { registerRouterCommand } from "./command.ts";
import { LARGEST_CONTEXT_WINDOW, PROVIDER, thinkingCaps } from "./contract.ts";
import type { VirtualModel } from "./contract.ts";
import { catalogOf, createRouter } from "./route.ts";
import { runRule } from "./sandbox.ts";
import { createStandIn, registerStandIn } from "./stand-in.ts";
import { openRouterStore } from "./store.ts";
import { registerTools } from "./tools.ts";
import type { OperationHost } from "./tools.ts";

const now = () => Date.now();

type SettingsContext = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;

function piSettings(ctx: SettingsContext): SettingsManager {
  return SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
}

function compactionReserve(ctx: SettingsContext, id: string): number {
  const settings = piSettings(ctx).getCompactionSettings({ provider: PROVIDER, id });

  return settings.enabled ? settings.reserveTokens : 0;
}

function warn(ctx: Pick<ExtensionContext, "hasUI" | "ui">, text: string): void {
  const line = replaceControlCharacters(`Router: ${text}`);
  const wouldGarbleParentScreen = process.stdin.isRaw;

  if (ctx.hasUI) {
    ctx.ui.notify(line, "warning");
  } else if (!wouldGarbleParentScreen) {
    process.stderr.write(`${line}\n`);
  }
}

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

  const standIn = createStandIn({ store: saved, runRule });
  const route = createRouter({
    standIn,
    store: saved,
    runRule,
    now,
    recordUsage: (record) => {
      pi.appendUsage(record);
    },
  });
  const registered = new Map<string, VirtualModel["max_thinking_level"] | undefined>();
  let hasWarnedAboutFallback = false;

  function warnAboutFallback(ctx: ExtensionContext, problem: string): void {
    if (!hasWarnedAboutFallback) {
      hasWarnedAboutFallback = true;
      warn(ctx, `${problem}. Messages go to the first available route until it works again.`);
    }
  }

  function missingDefault(ctx: ExtensionContext): string | undefined {
    const settings = piSettings(ctx);
    const id = settings.getDefaultModel();

    if (settings.getDefaultProvider() !== PROVIDER || id === undefined || registered.has(id)) {
      return undefined;
    }

    const current = ctx.model === undefined ? "no model" : `${ctx.model.provider}/${ctx.model.id}`;

    return `Your default model ${PROVIDER}/${id} isn't available. Pi is using ${current}.`;
  }

  let registry: ExtensionContext["modelRegistry"] | undefined;

  function syncVirtualModels(replaceStandIn = false): string | undefined {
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
          contextWindow: LARGEST_CONTEXT_WINDOW,
          thinkingLevels: offeredLevels(cap),
          route: async (request, ctx) =>
            route(id, request, {
              modelRegistry: ctx.modelRegistry,
              sessionManager: ctx.sessionManager,
              getContextUsage: () => ctx.getContextUsage(),
              compactionReserve: (virtualModelId) => compactionReserve(ctx, virtualModelId),
              onDecisionFallback: (problem) => {
                warnAboutFallback(ctx, problem);
              },
            }),
        });
        registered.set(id, cap);
      }
    }

    if (registry !== undefined && enabled.some(({ rewrite_rules }) => rewrite_rules.length > 0)) {
      registerStandIn(registry, replaceStandIn);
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
    modelsChanged: () => syncVirtualModels(),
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
    registry = ctx.modelRegistry;
    adoptModelsKeptByReload(ctx);
    hasWarnedAboutFallback = false;
    const problems = [syncVirtualModels(true), missingDefault(ctx)].filter(
      (problem) => problem !== undefined,
    );

    if (problems.length > 0) {
      warn(ctx, problems.join(" "));
    }
  });
}
