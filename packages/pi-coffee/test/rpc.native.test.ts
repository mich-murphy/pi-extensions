import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Frame } from "./support/child.native";
import { coffeeIndex, isolated, lines, parseFrame, trackCoffee } from "./support/child.native";

const cli = fileURLToPath(new URL("../../../node_modules/.bin/pi", import.meta.url));
const retryBarrier = "Coffee core retry in progress";
const thresholdBarrier = "Coffee threshold compaction in progress";
const runBarrier = "Coffee run after compaction";
const manualBarrier = "Coffee manual compaction in progress";

const extension = `
import coffee from ${JSON.stringify(coffeeIndex)};
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
export default function (pi) {
  let manualTick;
  const coffeeApi = {
    ...pi,
    on(name, handler) {
      if (name !== 'session_before_compact') return pi.on(name, handler);
      return pi.on(name, (event, ctx) => {
        if (event.reason !== 'manual') return handler(event, ctx);
        const every = globalThis.setInterval;
        globalThis.setInterval = (tick, ...args) => {
          manualTick = tick;
          return every(tick, ...args);
        };
        try { return handler(event, ctx); }
        finally { globalThis.setInterval = every; }
      });
    },
  };
  const platform = process.platform;
  Object.defineProperty(process, 'platform', {value: 'darwin'});
  try { coffee(coffeeApi); }
  finally { Object.defineProperty(process, 'platform', {value: platform}); }
  let step = 0;
  let scenario;
  let ui;
  let compacted = false;
  pi.on('session_start', (_event, ctx) => { step = 0; compacted = false; manualTick = undefined; ui = ctx.ui; });
  pi.registerCommand('coffee-fixture', {handler: async (name, ctx) => {
    scenario = name;
    step = 0;
    compacted = false;
    ui = ctx.ui;
  }});
  pi.registerCommand('coffee-fixture-tick', {handler: async (_args, ctx) => {
    if (!manualTick || !ctx.isIdle()) throw new Error('Expected a manual compaction watch and idle Pi');
    const tick = manualTick;
    manualTick = undefined;
    tick();
  }});
  pi.on('session_before_compact', async (event, ctx) => {
    const title = event.reason === 'manual' ? ${JSON.stringify(manualBarrier)} : ${JSON.stringify(thresholdBarrier)};
    if (!await ctx.ui.confirm(title, 'Continue the offline scenario?')) return {cancel: true};
    compacted = true;
    const {firstKeptEntryId, tokensBefore} = event.preparation;
    return {compaction: {summary: 'Synthetic summary', firstKeptEntryId, tokensBefore}};
  });
  pi.on('before_agent_start', (event) => {
    if (scenario === 'failure' && compacted) event.systemPromptOptions.selectedTools = null;
  });
  const cost = {input: 0, output: 0, cacheRead: 0, cacheWrite: 0};
  pi.registerProvider('coffee-offline', {
    baseUrl: 'coffee-offline://no-network', apiKey: 'synthetic', api: 'coffee-script',
    models: [{id: 'script', name: 'Coffee scripted', contextWindow: 20000, maxTokens: 1000, reasoning: false, input: ['text'], cost}],
    streamSimple(model) {
      const stream = createAssistantMessageEventStream();
      const call = ++step;
      void (async () => {
        const retry = scenario === 'retry';
        const aborted = (scenario === 'prelude' || scenario === 'failure') && call === 2;
        const error = retry && call === 2;
        if (retry && call === 3) await ui.confirm(${JSON.stringify(retryBarrier)}, 'Release retry');
        if (scenario === 'prelude' && call === 3) await ui.confirm(${JSON.stringify(runBarrier)}, 'Release run');
        const input = aborted || (retry && call === 3) ? 17999 : 20;
        const message = {
          role: 'assistant', content: [{type: 'text', text: 'Synthetic response'}],
          api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          usage: {input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: {...cost, total: 0}},
          stopReason: error ? 'error' : aborted ? 'aborted' : 'stop',
          ...(error ? {errorMessage: 'Connection error.'} : {}),
        };
        if (error || aborted) stream.push({type: 'error', reason: message.stopReason, error: message});
        else stream.push({type: 'done', reason: 'stop', message});
        stream.end(message);
      })();
      return stream;
    },
  });
}
`;

function connect(scope: ReturnType<typeof isolated>) {
  const preload = scope.file("preload.mjs", trackCoffee);
  const plugin = scope.file("scenario.ts", extension);
  const run = scope.launch(
    process.execPath,
    [
      "--import",
      preload,
      cli,
      "--offline",
      "--mode",
      "rpc",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "-e",
      plugin,
      "--provider",
      "coffee-offline",
      "--model",
      "script",
    ],
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 5000, keepRecentTokens: 1 },
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
    }),
  );
  const io = lines(run);
  const frames: Array<Frame> = [];
  const send = (request: object) => {
    io.send(JSON.stringify(request));
  };
  const wait = async (match: (frame: Frame) => boolean, from: number) => {
    for (let index = from; ; index += 1) {
      const frame = frames[index] ?? parseFrame(await io.next());
      if (index === frames.length) {
        frames.push(frame);
      }
      if (match(frame)) {
        return frame;
      }
    }
  };
  const type = async (name: string, from: number) => wait((frame) => frame.type === name, from);
  const response = async (id: string, from: number) =>
    wait((frame) => frame.type === "response" && "id" in frame && frame.id === id, from);
  const barrier = async (title: string, from: number) =>
    wait(
      (frame) => frame.type === "extension_ui_request" && "title" in frame && frame.title === title,
      from,
    );
  return { ...run, send, frames, type, response, barrier };
}

type RPC = ReturnType<typeof connect>;

function records(rpc: RPC, from: number, type: string) {
  return rpc.frames.slice(from).filter((frame) => frame.type === type);
}

function assertOneHold(rpc: RPC, from: number) {
  const entries = records(rpc, from, "hold");
  expect(entries).toHaveLength(1);
  const [hold] = entries;
  if (hold === undefined || !("pid" in hold) || typeof hold.pid !== "number") {
    throw new Error("Missing owned caffeinate PID");
  }
  expect(hold).toStrictEqual({
    type: "hold",
    pid: hold.pid,
    file: "/usr/bin/caffeinate",
    args: ["-i", "-s", "-w", String(rpc.child.pid)],
  });
  expect(records(rpc, from, "released")).toStrictEqual([]);
  return hold.pid;
}

function reply(rpc: RPC, frame: Frame, confirmed: boolean) {
  expect(frame).toMatchObject({ method: "confirm" });
  if (!("id" in frame) || typeof frame.id !== "string") {
    throw new Error("Confirm has no request id");
  }
  rpc.send({ type: "extension_ui_response", id: frame.id, confirmed });
}

async function turn(rpc: RPC, id: string) {
  const from = rpc.frames.length;
  rpc.send({ type: "prompt", id, message: `Synthetic ${id} with retained history for compaction` });
  await expect(rpc.response(id, from)).resolves.toMatchObject({ success: true });
  await rpc.type("agent_settled", from);
  const released = await rpc.type("released", from);
  const [hold] = records(rpc, from, "hold");
  expect(records(rpc, from, "hold")).toHaveLength(1);
  expect(released).toMatchObject({
    pid: hold && "pid" in hold ? hold.pid : undefined,
    signal: "SIGTERM",
  });
}

async function seed(rpc: RPC, scenario: string, prompts: ReadonlyArray<string>) {
  const from = rpc.frames.length;
  rpc.send({ type: "new_session", id: "new" });
  await expect(rpc.response("new", from)).resolves.toMatchObject({
    success: true,
    data: { cancelled: false },
  });
  rpc.send({ type: "prompt", id: "configure", message: `/coffee-fixture ${scenario}` });
  await expect(rpc.response("configure", from)).resolves.toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
  for (const prompt of prompts) {
    await turn(rpc, prompt);
  }
  return rpc.frames.length;
}

async function assertEnd(rpc: RPC, from: number, pid: number, runs: ReadonlyArray<string>) {
  await expect(rpc.type("released", from)).resolves.toStrictEqual({
    type: "released",
    pid,
    code: null,
    signal: "SIGTERM",
  });
  await assertIdle(rpc);
  const order = (names: ReadonlyArray<string>) =>
    rpc.frames
      .slice(from)
      .map(({ type }) => type)
      .filter((type) => names.includes(type));
  expect(order(["agent_start", "agent_settled"])).toStrictEqual(runs);
  expect(order(["agent_start", "released"])).toStrictEqual([
    ...runs.filter((type) => type === "agent_start"),
    "released",
  ]);
  expect(records(rpc, from, "hold")).toHaveLength(1);
  expect(rpc.child.exitCode).toBeNull();
  expect(rpc.child.signalCode).toBeNull();
}

async function assertIdle(rpc: RPC) {
  const cursor = rpc.frames.length;
  rpc.send({ type: "get_state", id: "idle" });
  await expect(rpc.response("idle", cursor)).resolves.toMatchObject({
    success: true,
    data: { isStreaming: false, isCompacting: false },
  });
}

async function coreRetryThenCompaction(rpc: RPC) {
  const from = await seed(rpc, "retry", ["seed"]);
  rpc.send({ type: "prompt", id: "retry", message: "Retry then compact" });
  await expect(rpc.response("retry", from)).resolves.toMatchObject({ success: true });
  const retry = await rpc.barrier(retryBarrier, from);
  const pid = assertOneHold(rpc, from);
  expect(records(rpc, from, "auto_retry_start")).toStrictEqual([
    expect.objectContaining({ attempt: 1, errorMessage: "Connection error." }),
  ]);
  reply(rpc, retry, true);
  const threshold = await rpc.barrier(thresholdBarrier, from);
  expect(assertOneHold(rpc, from)).toBe(pid);
  reply(rpc, threshold, true);
  await expect(rpc.type("compaction_end", from)).resolves.toMatchObject({
    reason: "threshold",
    aborted: false,
    result: { summary: "Synthetic summary" },
  });
  await assertEnd(rpc, from, pid, ["agent_start", "agent_start", "agent_settled"]);
  expect(records(rpc, from, "auto_retry_start")).toHaveLength(1);
}

async function thresholdPrelude(
  rpc: RPC,
  scenario: "prelude" | "failure",
  finish: (rpc: RPC, from: number, pid: number) => Promise<void>,
) {
  const from = await seed(rpc, scenario, ["seed", "aborted"]);
  rpc.send({ type: "prompt", id: "prelude", message: "Begin after the aborted response" });
  const barrier = await rpc.barrier(thresholdBarrier, from);
  const pid = assertOneHold(rpc, from);
  expect(records(rpc, from, "agent_start")).toStrictEqual([]);
  reply(rpc, barrier, true);
  await expect(rpc.type("compaction_end", from)).resolves.toMatchObject({
    reason: "threshold",
    aborted: false,
    result: { summary: "Synthetic summary" },
  });
  await finish(rpc, from, pid);
}

async function manualCompaction(rpc: RPC, confirmed: boolean, response: object) {
  const from = await seed(rpc, "manual", ["seed", "more-history"]);
  rpc.send({ type: "compact", id: "compact" });
  const barrier = await rpc.barrier(manualBarrier, from);
  const pid = assertOneHold(rpc, from);
  reply(rpc, barrier, confirmed);
  await expect(rpc.response("compact", from)).resolves.toMatchObject(response);
  await assertIdle(rpc);
  const cursor = rpc.frames.length;
  rpc.send({ type: "prompt", id: "tick", message: "/coffee-fixture-tick" });
  await expect(rpc.response("tick", cursor)).resolves.toMatchObject({
    success: true,
    data: { disposition: "handled" },
  });
  await assertEnd(rpc, from, pid, []);
}

function assertPreparationError(response: Frame) {
  expect("error" in response ? response.error : undefined).toContain("reading 'length'");
}

describe("Coffee with pinned Pi's offline RPC lifecycle", () => {
  test("one hold spans retry and compaction; prelude, preparation failure, and both manual outcomes release it", async (t) => {
    const rpc = connect(isolated(t));
    await coreRetryThenCompaction(rpc);
    await thresholdPrelude(rpc, "prelude", async (client, from, pid) => {
      await expect(client.response("prelude", from)).resolves.toMatchObject({ success: true });
      const barrier = await client.barrier(runBarrier, from);
      expect(assertOneHold(client, from)).toBe(pid);
      reply(client, barrier, true);
      await assertEnd(client, from, pid, ["agent_start", "agent_settled"]);
    });
    await thresholdPrelude(rpc, "failure", async (client, from, pid) => {
      const response = await client.response("prelude", from);
      expect(response).toMatchObject({ success: false });
      assertPreparationError(response);
      await assertIdle(client);
      await assertEnd(client, from, pid, []);
    });
    await manualCompaction(rpc, true, { success: true, data: { summary: "Synthetic summary" } });
    await manualCompaction(rpc, false, { success: false, error: "Compaction cancelled" });
    rpc.child.stdin.end();
    await expect(rpc.closed).resolves.toStrictEqual({ code: 0, signal: null });
  });
});
