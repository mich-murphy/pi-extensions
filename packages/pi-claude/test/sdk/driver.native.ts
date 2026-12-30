import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { cacheJourney } from "./cache-cases.native";
import {
  bashPrefix,
  cacheCases,
  deferred,
  escapes,
  families,
  generatedPlan,
  recoveryCases,
  textCases,
} from "./cases.native";
import type { GeneratedPlan } from "./cases.native";
import { toolJourney } from "./journeys.native";
import { split } from "./messages.native";
import { declaration, idleModels, request, usingScenario } from "./probe.native";

async function textTurns(sample: GeneratedPlan["text"]) {
  const responses = families.map(() => ({
    text: split(`OFFLINE_TEXT_${sample.suffix}`, sample.split),
  }));
  return usingScenario({ responses }, async (state) => {
    for (const family of families) {
      await state.probe(family, request(), { reasoning: "medium" });
    }
  });
}

async function deferredTurns(sample: GeneratedPlan["text"], escape: string) {
  const values = [
    `OFFLINE_TEXT_${sample.suffix}`,
    `nested/probe-${sample.suffix}.txt`,
    bashPrefix + escape,
  ];
  const responses = deferred.map(({ name, field }, i) => ({
    tools: [
      {
        name: `mcp__pi__${name}`,
        id: `deferred-${i}`,
        json: split(JSON.stringify({ [field]: values[i] }), sample.split),
      },
    ],
  }));
  return usingScenario({ responses }, async (state) => {
    for (const { family, name, field } of deferred) {
      await state.probe(family, request([declaration(name, field)]), {
        reasoning: "medium",
      });
    }
  });
}

async function projectIsolation(empty: boolean) {
  return usingScenario(
    { responses: [{ text: ["sdk-wire-fixture-ok"] }], hello: true },
    async (state) => {
      await mkdir(join(state.cwd, ".claude"));
      await Promise.all([
        writeFile(join(state.cwd, "CLAUDE.md"), "wire-host-project-instruction-sentinel"),
        writeFile(
          join(state.cwd, ".claude", "settings.json"),
          JSON.stringify({
            env: {
              ANTHROPIC_CUSTOM_HEADERS: "x-pi-host-settings: wire-host-project-settings-sentinel",
            },
          }),
        ),
      ]);
      await state.probe("sonnet", request(empty ? [] : undefined));
    },
  );
}

async function refusal() {
  return usingScenario(
    { responses: [{ text: ["partial"], refusal: "cyber" }], hello: true },
    async (state) => {
      await state.probe("sonnet", request([]));
    },
  );
}

async function retry(status: 503 | 529) {
  return usingScenario({ responses: [{ status }], hello: true }, async (state) => {
    await state.probe("sonnet", request([]), { maxRetries: 0 });
  });
}

function makeJobs(sample: GeneratedPlan) {
  return {
    text0: async () => textTurns(textCases[0]),
    text1: async () => textTurns(textCases[1]),
    text2: async () => textTurns(sample.text),
    deferred0: async () => deferredTurns(textCases[0], escapes[0]),
    deferred1: async () => deferredTurns(textCases[1], escapes[1]),
    deferred2: async () => deferredTurns(sample.text, sample.escape),
    cache0: async () => cacheJourney(cacheCases[0]),
    cache1: async () => cacheJourney(cacheCases[1]),
    cache2: async () => cacheJourney(sample.cache),
    empty: async () => projectIsolation(true),
    read: async () => projectIsolation(false),
    retry503: async () => retry(503),
    retry529: async () => retry(529),
    refusal,
    siblings: async () => toolJourney("siblings"),
    bare: async () => toolJourney("bare"),
    schema: async () => toolJourney("schema"),
    malformed: async () => toolJourney("malformed"),
    inject0: async () => toolJourney("inject", recoveryCases[0]),
    malformed0: async () => toolJourney("malformed", recoveryCases[0]),
    inject1: async () => toolJourney("inject", recoveryCases[1]),
    malformed1: async () => toolJourney("malformed", recoveryCases[1]),
    inject2: async () => toolJourney("inject", sample.recovery),
    malformed2: async () => toolJourney("malformed", sample.recovery),
    cancelled: async () => toolJourney("cancelled"),
    contradiction: async () => toolJourney("contradiction"),
    idle: idleModels,
  };
}

export type Jobs = ReturnType<typeof makeJobs>;

export type Job = keyof Jobs;
export type Reports = {
  [K in Job]: { value: Awaited<ReturnType<Jobs[K]>> } | { error: string };
};

async function collect(jobs: Jobs, key: Job) {
  try {
    return [key, { value: await jobs[key]() }] as const;
  } catch (error) {
    const name =
      error instanceof Error &&
      ["AssertionError", "AbortError", "TypeError", "Error"].includes(error.name)
        ? error.name
        : "UnknownError";
    return [key, { error: `${key}: fixture raised ${name}` }] as const;
  }
}

async function main() {
  assert(basename(process.env.HOME ?? "").startsWith("pi-sdk-contract-"));
  const json = process.env.PI_SDK_OFFLINE_SAMPLE ?? "";
  assert(json.length <= 4096);
  const jobs = makeJobs(generatedPlan.parse(JSON.parse(json)));
  const idle = await collect(jobs, "idle");
  const pending = Object.keys(jobs).filter(
    (key): key is Job => key !== "idle" && Object.hasOwn(jobs, key),
  );
  const completed = [idle];
  const worker = async () => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) {
      completed.push(await collect(jobs, key));
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  const shutdown = once(process.stdin, "end");
  process.stdin.resume();
  process.stdout.write(`${JSON.stringify(Object.fromEntries(completed))}\n`);
  await shutdown;
}

if (process.env.PI_SDK_OFFLINE_CHILD === "1") {
  await main().catch(() => {
    process.exitCode = 1;
  });
}
