import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { BridgeEvent } from "../bridge";
import { models, undatedModelId } from "../models";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { ModelObservation, RunSdkQuery } from "../sdk/runner";
import { testClaudeExecutable } from "./claude-cli";
import { drain, modelFixture, requestFixture, textBlock } from "./fixtures";
import { offlineEnvironment, summarizeResult } from "./offline-sdk-observations";
import { replySse, splitAt } from "./offline-sdk-sse";
import { startOfflineTransport } from "./offline-sdk-transport";
import { assertModelMetadata } from "./sdk-model-metadata";

export const livePlanSchema = z.strictObject({
  kind: z.literal("live"),
  suffix: z.string().regex(/^[a-z0-9]{1,16}$/u),
  split: z.number().int().min(1).max(16),
  escapes: z
    .array(z.enum(["'", '"', "\\", "\n", "(x)", "λ"]))
    .min(1)
    .max(8),
});

type LivePlan = z.infer<typeof livePlanSchema>;

type SelectorCase = {
  readonly id: string;
  readonly canonical: string;
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly adaptive: boolean;
};

const selectorCases: ReadonlyArray<SelectorCase> = models.map((entry) => ({
  id: entry.id,
  canonical: entry.canonicalModel,
  contextWindow: entry.contextWindow,
  maxTokens: entry.maxTokens,
  adaptive: entry.canonicalModel !== "claude-haiku-4-5",
}));

type Probe = SelectorCase & {
  readonly marker: string;
  readonly tool?: { readonly name: string; readonly field: string; readonly value: string };
};

function findSelector(id: string): SelectorCase {
  const entry = selectorCases.find((candidate) => candidate.id === id);
  if (entry === undefined) {
    throw new Error(`missing selector ${id}`);
  }

  return entry;
}

function probes(plan: LivePlan): ReadonlyArray<Probe> {
  const marker = `OFFLINE_TEXT_${plan.suffix}`;
  const fable = findSelector("claude-5.2-fable");
  const legacy = findSelector("claude-4.5-haiku");

  return [
    ...selectorCases.map((selector) => ({ ...selector, marker })),
    { ...fable, marker, tool: { name: "contract_probe", field: "value", value: marker } },
    {
      ...fable,
      marker,
      tool: { name: "read", field: "path", value: `nested/probe-${plan.suffix}.txt` },
    },
    {
      ...legacy,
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

async function observeProbe(probe: Probe, baseUrl: string, executable: string, version: string) {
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
  const events = await drain(
    run(
      requestFor(probe),
      {
        ...modelFixture({ id: probe.id, reasoning: true }),
        contextWindow: probe.contextWindow,
        maxTokens: probe.maxTokens,
      },
      { reasoning: "medium", signal: AbortSignal.timeout(5000) },
    ),
  );
  const observation = observations[0];

  return {
    results,
    initMatches,
    limitsMatch:
      observations.length === 1 &&
      observation !== undefined &&
      undatedModelId(observation.canonicalModel) === probe.canonical &&
      observation.contextWindow === probe.contextWindow &&
      observation.maxOutputTokens === probe.maxTokens,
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

async function verifyOfflineModelMetadata(baseUrl: string, executable: string): Promise<boolean> {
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
    assertModelMetadata(
      supported,
      models.filter((entry) => entry.canonicalModel !== "claude-haiku-4-5"),
    );

    return true;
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

function matchesReasoningWire(request: z.infer<typeof wireRequest>, probe: Probe): boolean {
  if (probe.adaptive) {
    return (
      request.thinking?.type === "adaptive" &&
      request.output_config?.effort === "medium" &&
      request.max_tokens === probe.maxTokens
    );
  }

  return (
    request.thinking?.type === "enabled" &&
    request.thinking.budget_tokens === 8192 &&
    request.max_tokens === probe.maxTokens
  );
}

export async function runLivePlan(plan: z.infer<typeof livePlanSchema>) {
  const executable = testClaudeExecutable();
  const version =
    execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 })
      .trim()
      .split(" ")[0] ?? "";
  const script = probes(plan);
  let current = 0;
  const wire: Array<{
    modelMatches: boolean;
    toolAdvertised: boolean;
    reasoningMatches: boolean;
  }> = [];
  const transport = await startOfflineTransport(
    () => current,
    (body, response) => {
      const probe = script[current - 1];
      if (probe === undefined) {
        throw new Error("missing scripted probe");
      }

      const request = wireRequest.parse(body);
      const { tool } = probe;
      const toolName = `mcp__pi__${tool?.name ?? ""}`;
      wire.push({
        modelMatches: undatedModelId(request.model) === probe.canonical,
        toolAdvertised:
          tool === undefined || request.tools?.some((item) => item.name === toolName) === true,
        reasoningMatches: matchesReasoningWire(request, probe),
      });
      replySse(response, {
        serial: current,
        model: request.model,
        stop: tool === undefined ? "end_turn" : "tool_use",
        blocks:
          tool === undefined
            ? [{ kind: "text", parts: splitAt(probe.marker, plan.split) }]
            : [
                {
                  kind: "tool",
                  name: toolName,
                  parts: splitAt(JSON.stringify({ [tool.field]: tool.value }), plan.split),
                },
              ],
      });
    },
  );

  try {
    const metadataOk = await verifyOfflineModelMetadata(transport.baseUrl, executable);
    const observed = [];

    for (const probe of script) {
      current += 1;
      observed.push(await observeProbe(probe, transport.baseUrl, executable, version));

      if (wire[current - 1]?.modelMatches === false) {
        break;
      }
    }

    return { metadataOk, observed, wire, ledger: transport.report() };
  } finally {
    await transport.close();
  }
}
