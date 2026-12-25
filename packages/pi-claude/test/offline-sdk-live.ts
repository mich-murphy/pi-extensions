import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { BridgeEvent } from "../bridge";
import { modelFamilyOf, models, undatedModelId } from "../models";
import type { ModelFamily } from "../models";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { ModelObservation, RunSdkQuery } from "../sdk/runner";
import { testClaudeExecutable } from "./claude-cli";
import { modelFixture, requestFixture, textBlock } from "./fixtures";
import {
  eventsThroughTerminal,
  joinCleanups,
  ledgerSchema,
  offlineEnvironment,
  resultSchema,
  summarizeResult,
} from "./offline-sdk-observations";
import { replySse, splitAt } from "./offline-sdk-sse";
import type { SseResponse } from "./offline-sdk-sse";
import { startOfflineTransport } from "./offline-sdk-transport";

export const liveModelsPlanSchema = z.strictObject({
  kind: z.literal("live-models"),
});

export const livePlanSchema = z.strictObject({
  kind: z.literal("live"),
  suffix: z.string().regex(/^[a-z0-9]{1,16}$/u),
  split: z.number().int().min(1).max(16),
  escapes: z
    .array(z.enum(["'", '"', "\\", "\n", "(x)", "λ"]))
    .min(1)
    .max(8),
});

const effortLevelSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

const modelMetadataRowSchema = z.object({
  value: z.string(),
  displayName: z.string(),
  description: z.string(),
  resolvedModel: z.string().exactOptional(),
  supportsEffort: z.boolean().exactOptional(),
  supportedEffortLevels: z.array(effortLevelSchema).exactOptional(),
  supportsAdaptiveThinking: z.boolean().exactOptional(),
});

const modelObservationSchema = z.object({
  canonicalModel: z.string(),
  contextWindow: z.number().nullable(),
  maxOutputTokens: z.number().nullable(),
});

const observedProbeSchema = z.object({
  id: z.string(),
  results: z.array(resultSchema),
  initMatches: z.boolean(),
  observationCount: z.number(),
  observation: modelObservationSchema.nullable(),
  cleanText: z.boolean(),
  deltas: z.number(),
  intactCall: z.boolean(),
});

const observedWireSchema = z.object({
  id: z.string(),
  model: z.string(),
  modelMatches: z.boolean(),
  toolAdvertised: z.boolean(),
  maxTokens: z.number().nullable(),
  thinkingType: z.string().nullable(),
  thinkingBudget: z.number().nullable(),
  effort: z.string().nullable(),
});

export const liveModelsReportSchema = z.object({
  supportedModels: z.array(modelMetadataRowSchema),
  observed: z.array(observedProbeSchema),
  wire: z.array(observedWireSchema),
  ledger: ledgerSchema,
});

export const liveReportSchema = z.object({
  observed: z.array(observedProbeSchema),
  wire: z.array(observedWireSchema),
  ledger: ledgerSchema,
});

type LivePlan = z.infer<typeof livePlanSchema>;

type SelectorCase = {
  readonly id: string;
  readonly family: ModelFamily;
  readonly contextWindow: number;
  readonly maxTokens: number;
};

const selectorCases: ReadonlyArray<SelectorCase> = models.map((entry) => ({
  id: entry.id,
  family: entry.sdkModel,
  contextWindow: entry.contextWindow,
  maxTokens: entry.maxTokens,
}));

type Probe = SelectorCase & {
  readonly marker: string;
  readonly tool?: { readonly name: string; readonly field: string; readonly value: string };
};

function findSelector(family: ModelFamily): SelectorCase {
  const entry = selectorCases.find((candidate) => candidate.family === family);
  if (entry === undefined) {
    throw new Error(`missing selector ${family}`);
  }

  return entry;
}

function modelProbes(): ReadonlyArray<Probe> {
  return selectorCases.map((selector) => ({ ...selector, marker: "OFFLINE_MODEL_CHECK" }));
}

function probes(plan: LivePlan): ReadonlyArray<Probe> {
  const marker = `OFFLINE_TEXT_${plan.suffix}`;
  const fable = findSelector("fable");
  const haiku = findSelector("haiku");

  return [
    ...selectorCases.map((selector) => ({ ...selector, marker })),
    { ...fable, marker, tool: { name: "contract_probe", field: "value", value: marker } },
    {
      ...fable,
      marker,
      tool: { name: "read", field: "path", value: `nested/probe-${plan.suffix}.txt` },
    },
    {
      ...haiku,
      marker,
      tool: {
        name: "bash",
        field: "command",
        value: `find . \\( -name '*.ts' \\) ${plan.escapes.join("")}`,
      },
    },
  ];
}

function requestFor(probe: Probe) {
  const { tool } = probe;

  return requestFixture({
    promptBlocks: [textBlock("Offline runner contract")],
    toolNames: new Set(tool === undefined ? [] : [tool.name]),
    tools:
      tool === undefined
        ? []
        : [
            {
              name: tool.name,
              description: "Inert fixture declaration, not an executable",
              parameters: {
                type: "object",
                properties: { [tool.field]: { type: "string" } },
                required: [tool.field],
              },
            },
          ],
  });
}

async function observeProbe(
  probe: Probe,
  baseUrl: string,
  executable: string,
  version: string,
  cleanups: Array<Promise<void>>,
) {
  const results: Array<ReturnType<typeof summarizeResult>> = [];
  const observations: Array<ModelObservation> = [];
  let initMatches = false;
  async function* runSdkQuery(params: Parameters<RunSdkQuery>[0]) {
    for await (const message of query(params)) {
      if (message.type === "result") {
        results.push(summarizeResult(message));
      }

      if (message.type === "system" && message.subtype === "init") {
        initMatches = message.claude_code_version === version;
      }

      yield message;
    }
  }
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: executable,
    runSdkQuery,
    modelObserver: (observation) => {
      observations.push(observation);
    },
    sdkEnvironment: {
      ...offlineEnvironment(baseUrl),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });
  const events = await eventsThroughTerminal(
    run(
      requestFor(probe),
      {
        ...modelFixture({ id: probe.id, reasoning: true }),
        contextWindow: probe.contextWindow,
        maxTokens: probe.maxTokens,
      },
      { reasoning: "medium", signal: AbortSignal.timeout(5000) },
    ),
    cleanups,
  );
  const first = observations[0];

  return {
    id: probe.id,
    results,
    initMatches,
    observationCount: observations.length,
    observation:
      first === undefined
        ? null
        : {
            canonicalModel: undatedModelId(first.canonicalModel),
            contextWindow: first.contextWindow ?? null,
            maxOutputTokens: first.maxOutputTokens ?? null,
          },
    ...summarizeProbe(probe, events),
  };
}

function matchesDeferredCall(terminal: BridgeEvent | undefined, tool: Probe["tool"]): boolean {
  if (terminal?.type !== "tool_calls" || terminal.calls.length !== 1 || tool === undefined) {
    return false;
  }
  const call = terminal.calls[0];

  return (
    call?.name === tool.name && isDeepStrictEqual(call.arguments, { [tool.field]: tool.value })
  );
}

function summarizeProbe(probe: Probe, events: ReadonlyArray<BridgeEvent>) {
  const chunks = events.flatMap((event) => (event.type === "text_delta" ? [event.text] : []));
  const terminal = events.at(-1);

  return {
    cleanText:
      terminal?.type === "done" && terminal.reason === "stop" && chunks.join("") === probe.marker,
    deltas: chunks.length,
    intactCall: matchesDeferredCall(terminal, probe.tool),
  };
}

// oxlint-disable-next-line eslint/require-yield -- Metadata probe keeps SDK input open until abort.
async function* idlePrompt(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
  if (!signal.aborted) {
    await once(signal, "abort");
  }
}

async function readOfflineModelMetadata(baseUrl: string, executable: string) {
  const abortController = new AbortController();
  const sdkQuery = query({
    prompt: idlePrompt(abortController.signal),
    options: {
      abortController,
      pathToClaudeCodeExecutable: executable,
      env: {
        ...offlineEnvironment(baseUrl),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      persistSession: false,
      settingSources: [],
      tools: [],
    },
  });

  try {
    const supported = await sdkQuery.supportedModels();

    return supported.map((row) => ({
      value: row.value,
      displayName: row.displayName,
      description: row.description,
      ...(row.resolvedModel !== undefined && { resolvedModel: row.resolvedModel }),
      ...(row.supportsEffort !== undefined && { supportsEffort: row.supportsEffort }),
      ...(row.supportedEffortLevels !== undefined && {
        supportedEffortLevels: row.supportedEffortLevels,
      }),
      ...(row.supportsAdaptiveThinking !== undefined && {
        supportsAdaptiveThinking: row.supportsAdaptiveThinking,
      }),
    }));
  } finally {
    abortController.abort();
    sdkQuery.close();
  }
}

const wireRequest = z.object({
  model: z.string(),
  max_tokens: z.number().optional(),
  thinking: z
    .object({
      type: z.string(),
      budget_tokens: z.number().optional(),
    })
    .optional(),
  output_config: z.object({ effort: z.string().optional() }).optional(),
  tools: z.array(z.object({ name: z.string() })).optional(),
});

function piToolName(probe: Probe): string {
  return `mcp__pi__${probe.tool?.name ?? ""}`;
}

function observeWire(probe: Probe, request: z.infer<typeof wireRequest>) {
  const canonicalWireModel = undatedModelId(request.model);
  const toolName = piToolName(probe);

  return {
    id: probe.id,
    model: canonicalWireModel,
    modelMatches: modelFamilyOf(canonicalWireModel) === probe.family,
    toolAdvertised:
      probe.tool === undefined || request.tools?.some((item) => item.name === toolName) === true,
    maxTokens: request.max_tokens ?? null,
    thinkingType: request.thinking?.type ?? null,
    thinkingBudget: request.thinking?.budget_tokens ?? null,
    effort: request.output_config?.effort ?? null,
  };
}

function scriptedReply(
  probe: Probe,
  request: z.infer<typeof wireRequest>,
  serial: number,
  split: number,
): SseResponse {
  const { tool } = probe;

  return {
    serial,
    model: request.model,
    stop: tool === undefined ? "end_turn" : "tool_use",
    blocks:
      tool === undefined
        ? [{ kind: "text", parts: splitAt(probe.marker, split) }]
        : [
            {
              kind: "tool",
              name: piToolName(probe),
              parts: splitAt(JSON.stringify({ [tool.field]: tool.value }), split),
            },
          ],
  };
}

async function runLiveProbes(
  script: ReadonlyArray<Probe>,
  split: number,
  includeMetadata: boolean,
) {
  const executable = testClaudeExecutable();
  const version =
    execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 })
      .trim()
      .split(" ")[0] ?? "";
  let current = 0;
  const wire: Array<z.infer<typeof observedWireSchema>> = [];
  const transport = await startOfflineTransport(
    () => current,
    (body, response) => {
      const probe = script[current - 1];
      if (probe === undefined) {
        throw new Error("missing scripted probe");
      }

      const request = wireRequest.parse(body);
      wire.push(observeWire(probe, request));
      replySse(response, scriptedReply(probe, request, current, split));
    },
  );

  try {
    const supportedModels = includeMetadata
      ? await readOfflineModelMetadata(transport.baseUrl, executable)
      : [];
    const observed = [];
    const cleanups: Array<Promise<void>> = [];

    for (const probe of script) {
      current += 1;
      observed.push(await observeProbe(probe, transport.baseUrl, executable, version, cleanups));

      if (wire[current - 1]?.modelMatches === false) {
        break;
      }
    }

    await joinCleanups(cleanups);

    return { supportedModels, observed, wire, ledger: transport.report() };
  } finally {
    await transport.close();
  }
}

export async function runLiveModelsPlan() {
  return runLiveProbes(modelProbes(), 8, true);
}

export async function runLivePlan(plan: z.infer<typeof livePlanSchema>) {
  const { observed, wire, ledger } = await runLiveProbes(probes(plan), plan.split, false);

  return { observed, wire, ledger };
}
