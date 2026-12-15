import path from "node:path";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import { Agent, Thinking } from "./result.ts";

const decodeAgent = Schema.decodeUnknownSync(Agent);
const decodeThinking = Schema.decodeUnknownSync(Thinking);
const agyModelPattern = /^[\w][\w.-]*$/u;
const piModelPattern = /^[\w.-]+\/[\w.:-]+(?:\/[\w.:-]+)*$/u;

function integer(value: string, name: string, max: number): number {
  const number = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new Error(`--${name} must be an integer from 1 to ${max}`);
  }
  return number;
}

function httpsProbe(value: string): string {
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("--probe-url must be an HTTPS URL without credentials");
  }
  return url.href;
}

function modelFor(agent: typeof Agent.Type, model: string | undefined): string {
  const pattern = agent === "agy" ? agyModelPattern : piModelPattern;
  if (model === undefined || !pattern.test(model)) {
    throw new Error(
      agent === "agy" ? "Specify --model <agy-model-id>" : "Specify --model <provider/id>",
    );
  }
  return model;
}

function checkAgyOptions(
  thinking: string | undefined,
  extensions: ReadonlyArray<string> | undefined,
) {
  if (thinking !== undefined) {
    throw new Error("--thinking is not supported with agy; choose the effort in --model");
  }
  if (extensions !== undefined) {
    throw new Error("--extension is only supported with pi");
  }
}

export function parseRunnerArgs(args: ReadonlyArray<string>) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      agent: { type: "string", default: "pi" },
      model: { type: "string" },
      thinking: { type: "string" },
      runs: { type: "string", default: "3" },
      task: { type: "string", multiple: true },
      "timeout-minutes": { type: "string", default: "30" },
      concurrency: { type: "string", default: "1" },
      extension: { type: "string", multiple: true },
      "probe-url": { type: "string" },
      "rerun-errors": { type: "boolean", default: false },
    },
  });
  const agent = decodeAgent(values.agent);
  const { model, thinking } = values;
  if (agent === "agy") {
    checkAgyOptions(thinking, values.extension);
  }
  const defaultProbe = agent === "agy" ? "https://antigravity.google" : "https://api.openai.com";
  return {
    agent,
    model: modelFor(agent, model),
    thinking: thinking === undefined ? null : decodeThinking(thinking),
    runs: integer(values.runs, "runs", 1_000_000),
    tasks: values.task ?? [],
    timeoutMs: integer(values["timeout-minutes"], "timeout-minutes", 35_791) * 60_000,
    concurrency: integer(values.concurrency, "concurrency", 1_000_000),
    extensions: (values.extension ?? []).map((entry) => path.resolve(entry)),
    probeUrl: httpsProbe(values["probe-url"] ?? defaultProbe),
    rerunErrors: values["rerun-errors"],
  };
}

export type RunnerOptions = ReturnType<typeof parseRunnerArgs>;
