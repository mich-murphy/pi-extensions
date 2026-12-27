import { readFile } from "node:fs/promises";
import { EvalFlags, JSException, QuickJS } from "quickjs-wasi";
import type { JSValueHandle } from "quickjs-wasi";
import type { RuleJob } from "./sandbox.ts";

const MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const LARGEST_STACK_THAT_FAILS_INSIDE_THE_VM_BYTES = 64 * 1024;
const RESULT_LIMIT = 256 * 1024;
const MESSAGE_LIMIT = 1000;

const HELPERS_CAPTURED_BEFORE_THE_RULE_LOADS = `(() => {
  const { parse, stringify } = JSON;
  const { apply } = Reflect;
  return {
    parse,
    call: async (rule, method, args) => stringify(await apply(rule[method], rule, args)),
  };
})()`;

type Timed<Value> = { readonly value: Value; readonly ms: number };

let cpuDeadline = Infinity;
let cpuLeft = 0;

function threadCpuMs(): number {
  const { user, system } = process.threadCpuUsage();

  return (user + system) / 1000;
}

function send(reply: object): void {
  process.send?.(reply);
}

async function parentMessage(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  process.once("message", resolve);
  await promise;
}

const JOB_FIELD_TYPES = Object.entries({
  source: "string",
  method: "string",
  argsJson: "string",
  cpuMs: "number",
} satisfies Record<keyof RuleJob, string>);

function isRuleJob(message: unknown): message is RuleJob {
  if (typeof message !== "object" || message === null) {
    return false;
  }

  const fields = new Map<string, unknown>(Object.entries(message));

  return JOB_FIELD_TYPES.every(([name, type]) => typeof fields.get(name) === type);
}

async function receiveJob(): Promise<RuleJob> {
  const { promise, resolve, reject } = Promise.withResolvers<RuleJob>();
  process.once("message", (message) => {
    if (isRuleJob(message)) {
      resolve(message);
    } else {
      reject(new TypeError("The sandbox received a rule it can't read."));
    }
  });

  return promise;
}

function ruleErrorText(thrown: JSValueHandle): string {
  return thrown.toString().replace(/^Error: /u, "");
}

function describe(error: unknown): string {
  if (!(error instanceof JSException)) {
    return (error instanceof Error ? error.message : String(error)).slice(0, MESSAGE_LIMIT);
  }

  try {
    return ruleErrorText(error.handle).slice(0, MESSAGE_LIMIT);
  } catch {
    return "The rule threw a value that can't be shown.";
  }
}

async function withinCpuLimit<Value>(
  limit: number,
  step: () => Promise<Value>,
): Promise<Timed<Value>> {
  const wallStart = performance.now();
  const cpuStart = threadCpuMs();
  cpuDeadline = cpuStart + cpuLeft;
  let outcome: { readonly value: Value } | { readonly problem: string };

  try {
    outcome = { value: await step() };
  } catch (error) {
    outcome = { problem: describe(error) };
  }

  cpuLeft -= threadCpuMs() - cpuStart;
  cpuDeadline = Infinity;

  if (cpuLeft < 0) {
    throw new Error(`The rule used more than ${limit} ms of CPU time.`);
  }

  if ("problem" in outcome) {
    throw new Error(outcome.problem);
  }

  return { value: outcome.value, ms: performance.now() - wallStart };
}

async function settle(vm: QuickJS, promise: JSValueHandle): Promise<JSValueHandle> {
  vm.executePendingJobs();

  if (promise.promiseState === 0) {
    throw new Error("The rule is waiting for a promise that never settles.");
  }

  const settled = await vm.resolvePromise(promise);

  if ("error" in settled) {
    throw new Error(ruleErrorText(settled.error));
  }

  return settled.value;
}

async function createVm(): Promise<QuickJS> {
  const wasm = await readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")));

  return QuickJS.create({
    wasm,
    memoryLimit: MEMORY_LIMIT_BYTES,
    maxStackSize: LARGEST_STACK_THAT_FAILS_INSIDE_THE_VM_BYTES,
    interruptHandler: () => threadCpuMs() > cpuDeadline,
  });
}

async function loadRule(
  vm: QuickJS,
  { source, method }: Pick<RuleJob, "source" | "method">,
): Promise<JSValueHandle> {
  const namespace = await settle(vm, vm.evalCode(source, "rule.js", EvalFlags.TYPE_MODULE));
  const rule = namespace.getProp("default");

  if (!rule.isObject) {
    throw new TypeError("The rule must default-export an object with a route method.");
  }

  for (const name of new Set(["route", method])) {
    if (!rule.getProp(name).isFunction) {
      throw new TypeError(`The rule's default export has no ${name} method.`);
    }
  }

  return rule;
}

async function serve(): Promise<void> {
  send({ step: "started" });
  const { source, method, argsJson, cpuMs } = await receiveJob();
  cpuLeft = cpuMs;
  const vm = await createVm();
  const helpers = vm.evalCode(HELPERS_CAPTURED_BEFORE_THE_RULE_LOADS);
  const args = vm.callFunction(helpers.getProp("parse"), vm.undefined, vm.newString(argsJson));
  const call = helpers.getProp("call");

  send({ step: "ready" });
  await parentMessage();
  const loaded = await withinCpuLimit(cpuMs, async () => loadRule(vm, { source, method }));

  send({ step: "loaded", loadMs: loaded.ms });
  await parentMessage();
  const returned = await withinCpuLimit(cpuMs, async () => {
    const json = await settle(
      vm,
      vm.callFunction(call, vm.undefined, loaded.value, vm.newString(method), args),
    );

    if (!json.isString) {
      throw new TypeError("The rule returned a value that isn't JSON.");
    }

    if (json.length > RESULT_LIMIT) {
      throw new RangeError(`The rule's result is longer than ${RESULT_LIMIT} characters.`);
    }

    return json.toString();
  });

  send({ step: "returned", json: returned.value, runMs: returned.ms });
}

async function stayAliveUntilKilledSoTheReplyIsRead(): Promise<void> {
  await parentMessage();
}

try {
  await serve();
} catch (error) {
  send({ step: "failed", message: describe(error) });
}

await stayAliveUntilKilledSoTheReplyIsRead();
