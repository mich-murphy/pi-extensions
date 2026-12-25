import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import type { RunSdkQuery } from "../sdk/runner";
import { testClaudeExecutable } from "./claude-cli";
import { drain, modelFixture, requestFixture } from "./fixtures";
import { ledgerSchema, offlineEnvironment } from "./offline-sdk-observations";
import { replySse } from "./offline-sdk-sse";
import { startOfflineTransport } from "./offline-sdk-transport";

export const isolationPlanSchema = z.strictObject({
  kind: z.literal("isolation"),
  emptyCatalog: z.literal(true).optional(),
});
export const retryPlanSchema = z.strictObject({
  kind: z.literal("retry"),
  status: z.union([z.literal(503), z.literal(529)]),
});
export const refusalPlanSchema = z.strictObject({
  kind: z.literal("refusal"),
  category: z.string(),
});

const instructionMarker = "wire-host-project-instruction-sentinel";
const settingsMarker = "wire-host-project-settings-sentinel";
const textMarker = "sdk-wire-fixture-ok";
const payloadSchema = z.object({
  model: z.string(),
  tools: z.array(z.object({ name: z.string() })).optional(),
});

export const retryReportSchema = z.object({
  ledger: ledgerSchema,
  text: z.string(),
  terminal: z.string().optional(),
  error: z.string().optional(),
});

export const refusalReportSchema = retryReportSchema.extend({ message: z.string().optional() });

export const wireReportSchema = retryReportSchema.extend({
  stop: z.enum(["stop", "length"]).optional(),
  tools: z.array(z.string()),
  mcpServers: z.array(z.object({ name: z.string(), status: z.string() })),
  hostInstructions: z.boolean(),
  hostSettings: z.boolean(),
});

async function installProject(home: string) {
  const workspace = join(home, "workspace");
  await mkdir(join(workspace, ".claude"), { recursive: true });
  await writeFile(join(workspace, "CLAUDE.md"), `# Offline fixture\n${instructionMarker}\n`);
  await writeFile(
    join(workspace, ".claude", "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_CUSTOM_HEADERS: `x-pi-host-settings: ${settingsMarker}` } }),
  );
  process.chdir(workspace);
}

async function runWireTurn(
  baseUrl: string,
  request = requestFixture(),
  runSdkQuery: RunSdkQuery = query,
) {
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: testClaudeExecutable(),
    runSdkQuery,
    sdkEnvironment: {
      ...offlineEnvironment(baseUrl),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  });
  const model = modelFixture({ id: "claude-haiku", reasoning: false });
  const events = await drain(
    run(request, model, { maxRetries: 0, signal: AbortSignal.timeout(8500) }),
  );
  const terminal = events.at(-1);
  return {
    text: events.flatMap((event) => (event.type === "text_delta" ? [event.text] : [])).join(""),
    terminal: terminal?.type,
    stop: terminal?.type === "done" ? terminal.reason : undefined,
    error: terminal?.type === "failed" ? terminal.error._tag : undefined,
    message: terminal?.type === "failed" ? terminal.error.message : undefined,
  };
}

export async function runWireContract(
  home: string,
  { emptyCatalog }: z.infer<typeof isolationPlanSchema>,
) {
  await installProject(home);
  const tools: Array<string> = [];
  const request = { tools, hostInstructions: false, hostSettings: false };
  let mcpServers: z.infer<typeof wireReportSchema>["mcpServers"] | undefined;
  async function* observeInit(params: Parameters<RunSdkQuery>[0]) {
    for await (const message of query(params)) {
      if (message.type === "system" && message.subtype === "init") {
        mcpServers = message.mcp_servers.map(({ name, status }) => ({ name, status }));
      }

      yield message;
    }
  }
  const transport = await startOfflineTransport(
    () => 1,
    (body, response, headers) => {
      const payload = payloadSchema.parse(body);
      request.tools = payload.tools?.map(({ name }) => name) ?? [];
      request.hostInstructions = JSON.stringify(body).includes(instructionMarker);
      request.hostSettings = headers["x-pi-host-settings"] === settingsMarker;
      replySse(response, {
        serial: 1,
        model: payload.model,
        stop: "end_turn",
        blocks: [{ kind: "text", parts: [textMarker] }],
      });
    },
    "messages-with-hello",
  );
  try {
    const catalog =
      emptyCatalog === true ? requestFixture({ toolNames: new Set() }) : requestFixture();
    const outcome = await runWireTurn(transport.baseUrl, catalog, observeInit);
    return { ledger: transport.report(), ...request, ...outcome, mcpServers };
  } finally {
    await transport.close();
  }
}

export async function runRetryContract({ status }: z.infer<typeof retryPlanSchema>) {
  const transport = await startOfflineTransport(
    () => 1,
    (_body, response) => {
      response.writeHead(status, { "content-type": "application/json", "retry-after": "0" });
      response.end(
        JSON.stringify({
          type: "error",
          error: {
            type: status === 529 ? "overloaded_error" : "api_error",
            message: "offline synthetic transient",
          },
        }),
      );
    },
    "messages-with-hello",
  );
  try {
    const outcome = await runWireTurn(transport.baseUrl);
    return { ledger: transport.report(), ...outcome };
  } finally {
    await transport.close();
  }
}

export async function runRefusalContract({ category }: z.infer<typeof refusalPlanSchema>) {
  const transport = await startOfflineTransport(
    () => 1,
    (body, response) => {
      replySse(response, {
        serial: 1,
        model: payloadSchema.parse(body).model,
        stop: "refusal",
        refusalCategory: category,
        blocks: [{ kind: "text", parts: ["partial"] }],
      });
    },
    "messages-with-hello",
  );
  try {
    const outcome = await runWireTurn(transport.baseUrl);
    return { ledger: transport.report(), ...outcome };
  } finally {
    await transport.close();
  }
}
