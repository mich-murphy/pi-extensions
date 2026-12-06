import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { BridgeEvent } from "../bridge";
import { undatedModelId } from "../models";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { testClaudeExecutable } from "./claude-cli";
import { drain, modelFixture, requestFixture, textBlock } from "./fixtures";
import { offlineEnvironment, summarizeResult } from "./offline-sdk-observations";
import { replySse, splitAt } from "./offline-sdk-sse";
import { startOfflineTransport } from "./offline-sdk-transport";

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

const selectorCases = [
  { id: "claude-5.2-fable", canonical: "claude-fable-5-2" },
  { id: "claude-5.5-sonnet", canonical: "claude-sonnet-5-5" },
  { id: "claude-5.5-opus", canonical: "claude-opus-5-5" },
  { id: "claude-5.5-haiku", canonical: "claude-haiku-5-5" },
  { id: "claude-4.5-haiku", canonical: "claude-haiku-4-5" },
] as const;

type Probe = (typeof selectorCases)[number] & {
  readonly marker: string;
  readonly tool?: { readonly name: string; readonly field: string; readonly value: string };
};

function probes(plan: LivePlan): ReadonlyArray<Probe> {
  const marker = `OFFLINE_TEXT_${plan.suffix}`;
  const fable = selectorCases[0];
  const legacy = selectorCases[4];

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
    sdkEnvironment: {
      ...offlineEnvironment(baseUrl),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });
  const events = await drain(
    run(requestFor(probe), modelFixture(probe), { signal: AbortSignal.timeout(5000) }),
  );
  return { results, initMatches, ...summarizeProbe(probe, events) };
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

const wireRequest = z.object({
  model: z.string(),
  tools: z.array(z.object({ name: z.string() })).optional(),
});

export async function runLivePlan(plan: z.infer<typeof livePlanSchema>) {
  const executable = testClaudeExecutable();
  const version =
    execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 })
      .trim()
      .split(" ")[0] ?? "";
  const script = probes(plan);
  let current = 0;
  const wire: Array<{ modelMatches: boolean; toolAdvertised: boolean }> = [];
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
    const observed = [];

    for (const probe of script) {
      current += 1;
      observed.push(await observeProbe(probe, transport.baseUrl, executable, version));

      if (wire[current - 1]?.modelMatches === false) {
        break;
      }
    }

    return { observed, wire, ledger: transport.report() };
  } finally {
    await transport.close();
  }
}
