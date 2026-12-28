import { readFile } from "node:fs/promises";
import nodeModule from "node:module";
import { EvalFlags, JSException, QuickJS } from "quickjs-wasi";
import type { JSValueHandle } from "quickjs-wasi";
import type { RuleJob } from "./sandbox.ts";

declare const Bun: {
  Transpiler: new (options: { loader: "ts" }) => { transformSync: (source: string) => string };
};

const MEMORY_LIMIT_BYTES = 128 * 1024 * 1024;
const LARGEST_STACK_THAT_FAILS_INSIDE_THE_VM_BYTES = 64 * 1024;
const RESULT_LIMIT = 256 * 1024;
const MESSAGE_LIMIT = 1000;

const HELPERS_CAPTURED_BEFORE_THE_RULE_LOADS = `(() => {
  const { parse, stringify } = JSON;
  const { isArray } = Array;
  const { apply } = Reflect;
  const { getPrototypeOf, hasOwn, prototype } = Object;
  const isObject = (value) => typeof value === "object" && value !== null;
  const isContainer = (value) => {
    if (value === null || value === undefined) return true;
    if (!isObject(value) || isArray(value)) return false;
    const parent = getPrototypeOf(value);
    return parent === prototype || parent === null;
  };
  const invoke = (rule, method, args) => apply(rule[method], rule, args);
  return {
    parse,
    call: async (rule, method, args) => stringify(await invoke(rule, method, args)),
    rewrite: async (rule, method, args) => {
      const input = args[0];
      const hadPrompt = hasOwn(input.request.context, "systemPrompt");
      const result = await invoke(rule, method, args);
      if (result === null || result === undefined) {
        const context = input.request?.context;
        const prompt = context?.systemPrompt;
        const fields = { __proto__: null, messages: context?.messages };
        if (prompt !== undefined || hadPrompt) fields.systemPrompt = prompt === undefined ? "" : prompt;
        return fields;
      }
      if (isArray(result)) return { __proto__: null, messages: result };
      if (!isObject(result)) return { __proto__: null };
      const { context, request } = result;
      if (!isContainer(context) || !isContainer(request)) return { __proto__: null, messages: null };
      const deepest = request?.context;
      if (!isContainer(deepest)) return { __proto__: null, messages: null };
      const fields = { __proto__: null };
      const winner = (key) => {
        if (isObject(deepest) && key in deepest) return deepest;
        if (isObject(context) && key in context) return context;
        if (key in result) return result;
      };
      const messages = winner("messages");
      if (messages !== undefined) fields.messages = messages.messages;
      const prompt = winner("systemPrompt");
      if (prompt !== undefined) {
        const value = prompt.systemPrompt;
        if (value !== undefined || hadPrompt) fields.systemPrompt = value;
      }
      return fields;
    },
    convert: (fields) => {
      let json = "";
      for (const key in fields) {
        const value = fields[key];
        const valid = key === "messages" ? isArray(value) : typeof value === "string";
        json += (json && ",") + stringify(key) + ":" + (valid ? stringify(value) ?? "null" : "null");
      }
      return "{" + json + "}";
    },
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

function stripTypes(source: string): string {
  return process.versions.bun === undefined
    ? nodeModule.stripTypeScriptTypes(source)
    : new Bun.Transpiler({ loader: "ts" }).transformSync(source);
}

async function rewriteModuleLoader() {
  const helpersId = "#radius/rewriter-helpers";
  const builtinId = "#radius/rewrite-rules/v1";
  const [helpers, builtins] = await Promise.all([
    readFile(new URL("./rewriter-helpers.ts", import.meta.url), "utf8"),
    readFile(new URL("./builtin-rewrite-rules.ts", import.meta.url), "utf8"),
  ]);
  const modules = new Map([
    [helpersId, stripTypes(helpers)],
    [builtinId, stripTypes(builtins)],
  ]);
  return {
    normalize: (base: string, name: string) =>
      base === builtinId && name === "./rewriter-helpers.ts" ? helpersId : name,
    load: (name: string) => {
      const source = modules.get(name);
      if (source === undefined) {
        throw new Error(`The rule cannot import ${name}.`);
      }
      return source;
    },
  };
}

async function createVm(rewrite: boolean): Promise<QuickJS> {
  const [wasm, moduleLoader] = await Promise.all([
    readFile(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm"))),
    rewrite ? rewriteModuleLoader() : undefined,
  ]);
  return QuickJS.create({
    ...(moduleLoader === undefined ? null : { moduleLoader }),
    wasm,
    memoryLimit: MEMORY_LIMIT_BYTES,
    maxStackSize: LARGEST_STACK_THAT_FAILS_INSIDE_THE_VM_BYTES,
    interruptHandler: () => threadCpuMs() > cpuDeadline,
  });
}

function requireMethods(rule: JSValueHandle, methods: ReadonlyArray<string>): JSValueHandle {
  if (!rule.isObject) {
    throw new TypeError(`The rule must default-export an object with a ${methods[0]} method.`);
  }
  for (const name of methods) {
    if (!rule.getProp(name).isFunction) {
      throw new TypeError(`The rule's default export has no ${name} method.`);
    }
  }
  return rule;
}

async function loadRule(
  vm: QuickJS,
  { source, method }: Pick<RuleJob, "source" | "method">,
): Promise<JSValueHandle> {
  const namespace = await settle(vm, vm.evalCode(source, "rule.js", EvalFlags.TYPE_MODULE));
  const methods = method === "afterClassify" ? ["route", method] : [method];
  return requireMethods(namespace.getProp("default"), methods);
}

async function serve(): Promise<void> {
  send({ step: "started" });
  const { source, method, argsJson, cpuMs } = await receiveJob();
  cpuLeft = cpuMs;
  const vm = await createVm(method === "rewrite");
  const helpers = vm.evalCode(HELPERS_CAPTURED_BEFORE_THE_RULE_LOADS);
  const args = vm.callFunction(helpers.getProp("parse"), vm.undefined, vm.newString(argsJson));
  const call = helpers.getProp(method === "rewrite" ? "rewrite" : "call");

  send({ step: "ready" });
  await parentMessage();
  const loaded = await withinCpuLimit(cpuMs, async () => loadRule(vm, { source, method }));

  send({ step: "loaded", loadMs: loaded.ms });
  await parentMessage();
  if (method === "rewrite") {
    const returned = await withinCpuLimit(cpuMs, async () =>
      settle(vm, vm.callFunction(call, vm.undefined, loaded.value, vm.newString(method), args)),
    );
    const json = vm.callFunction(helpers.getProp("convert"), vm.undefined, returned.value);
    send({ step: "returned", json: json.toString(), runMs: returned.ms });
    return;
  }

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
