import assert from "node:assert/strict";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createAgentSdkStream } from "../../bridge";
import registerClaudeProvider from "../../index";
import { split } from "./messages.native";
import type { Response } from "./messages.native";
import { modelFor, usingScenario } from "./probe.native";
import type { Scenario } from "./probe.native";

export const reserved = "pi_claude_sdk_validation_error";
export type Journey =
  | "siblings"
  | "bare"
  | "schema"
  | "inject"
  | "malformed"
  | "cancelled"
  | "contradiction";

function call(turn: number, index: number, name: string, json: ReadonlyArray<string>) {
  return { id: `call-${turn}-${index}`, name, json };
}

function responsesFor(
  journey: Journey,
  generated?: { suffix: string; split: number },
): Array<Response> {
  const canonical = "mcp__pi__probe";
  const json =
    generated === undefined
      ? ['{"value":"sibling-0"}']
      : split(`{"value":"corrected-${generated.suffix}"}`, generated.split);
  const first = call(1, 0, journey === "bare" ? "probe" : canonical, json);
  const final = {
    text: [generated === undefined ? "OFFLINE_OK" : `OFFLINE_OK_${generated.suffix}`],
  };
  switch (journey) {
    case "siblings": {
      return [{ tools: [first, call(1, 1, canonical, ['{"value":"sibling-1"}'])] }, final];
    }
    case "bare": {
      return [{ tools: [first] }, final];
    }
    case "cancelled":
    case "contradiction": {
      return [{ tools: [first] }];
    }
    case "schema":
    case "inject":
    case "malformed": {
      const invalid = `{"value":INVALID_JSON_${generated?.suffix ?? "fixture"}}`;
      const malformed = generated === undefined ? [invalid] : split(invalid, generated.split);
      const initial = { inject: json, schema: ["{}"], malformed }[journey];
      const corrected = generated === undefined ? ['{"value":"corrected"}'] : json;
      return [
        { tools: [call(1, 0, canonical, initial)] },
        { tools: [call(2, 0, canonical, corrected)] },
        final,
      ];
    }
    default: {
      throw new Error("unknown Pi journey");
    }
  }
}

function saved(manager: SessionManager) {
  const file = manager.getSessionFile();
  assert(file !== undefined);
  return SessionManager.open(file)
    .getEntries()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

async function piLoop(
  state: Scenario,
  manager: SessionManager,
  executions: Array<string>,
  reservedExecutions: Array<unknown>,
) {
  const { cwd } = state;
  const model = modelFor("sonnet");
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        registerClaudeProvider(pi);
        pi.registerTool({
          name: "probe",
          label: "Probe",
          description: "Offline recorder",
          parameters: Type.Object({ value: Type.String() }),
          async execute(_id, { value }) {
            executions.push(value);
            return { content: [{ type: "text", text: `recorded ${value}` }], details: undefined };
          },
        });
        pi.registerTool({
          name: reserved,
          label: "Recovery canary",
          description: "Must not execute",
          parameters: Type.Object({ error: Type.String() }),
          async execute(_id, args) {
            reservedExecutions.push(args);
            return { content: [], details: undefined };
          },
        });
        pi.registerProvider("claude", {
          api: "claude",
          apiKey: "offline",
          baseUrl: "offline://test",
          models: [model],
          streamSimple: (selected, context, options) =>
            createAgentSdkStream({ model: selected, context, options, run: state.run }),
        });
      },
    ],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    model,
    resourceLoader,
    settingsManager,
    sessionManager: manager,
    tools: ["probe", reserved],
  });
  try {
    await session.prompt("Use probe");
    return {
      active: session.agent.state.tools.map((tool: AgentTool) => tool.name),
      messages: saved(manager),
    };
  } finally {
    session.dispose();
  }
}

export async function toolJourney(journey: Journey, generated?: { suffix: string; split: number }) {
  const executions: Array<string> = [];
  const reservedExecutions: Array<unknown> = [];
  const beforeCorrection: Array<{
    messages: ReturnType<typeof saved>;
    executions: Array<string>;
    reservedExecutions: Array<unknown>;
  }> = [];
  let manager: SessionManager;
  return usingScenario(
    {
      responses: responsesFor(journey, generated),
      inject: journey === "inject",
      abortOnResult: journey === "cancelled",
      replaceTerminal: journey === "contradiction",
      onEntry: (number) => {
        if (number === 2) {
          beforeCorrection.push({
            messages: saved(manager),
            executions: [...executions],
            reservedExecutions: [...reservedExecutions],
          });
        }
      },
    },
    async (state) => {
      manager = SessionManager.create(state.cwd, state.cwd);
      return {
        ...(await piLoop(state, manager, executions, reservedExecutions)),
        beforeCorrection,
        executions,
        reservedExecutions,
      };
    },
  );
}

export type JourneyReport = Awaited<ReturnType<typeof toolJourney>>;
