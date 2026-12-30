import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { env, execPath } from "node:process";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { startChild } from "../../child-process.ts";
import { childSessions } from "../../child-session.ts";
import { CHILD_RPC, SAVED_STATE, TOOL_ANSWERS } from "../../contract.ts";
import type { StartChild, StartChildInput, ToolAnswer } from "../../contract.ts";
import { openStore, stateFile } from "../../state.ts";
import { host, state } from "../fixtures/coordinator-host.ts";
import { inputMarker } from "../fixtures/delivery-oracle.ts";
import type { Sent } from "../fixtures/delivery-oracle.ts";
import { transcriptChild } from "../fixtures/transcript-child.ts";
import { replayClock } from "./clock.ts";
import { nominalPeak } from "./convert.ts";
import type { Plan, RunScript } from "./convert.ts";
import { scoreReplay } from "./score.ts";
import type { Launch } from "./score.ts";
import { marker, outcomeOf, replayId, scriptsKey } from "./script.ts";
import type { Skip } from "./skips.ts";

const decodeState = Schema.decodeUnknownSync(Schema.fromJsonString(SAVED_STATE));
const decodeList = Schema.decodeUnknownSync(TOOL_ANSWERS.list);
type Clock = ReturnType<typeof replayClock>;
type Parent = Awaited<ReturnType<typeof host>>;
type Pi = { cli: ReadonlyArray<string>; scale: number };
const piChildLimit = 50;

function piChild(root: string, { cli, scale }: Pi, plan: Plan): StartChild {
  const agent = join(root, "agent");
  mkdirSync(agent);
  const provider = fileURLToPath(new URL("../fixtures/replay-provider.ts", import.meta.url));
  const file = join(root, "scripts.json");
  writeFileSync(
    file,
    JSON.stringify(plan.scripts.map((script) => ({ ...script, ms: script.ms * scale }))),
  );
  const [command = execPath, ...prefix] = cli;
  return (input) =>
    startChild(
      new URL("../../index.ts", import.meta.url),
      input,
      (_program, args, options) => {
        const child = spawn(
          command,
          [...prefix, "--offline", "--extension", provider, ...args.slice(args.indexOf("--mode"))],
          {
            ...options,
            env: {
              PATH: env.PATH,
              HOME: root,
              TMPDIR: root,
              PI_CODING_AGENT_DIR: agent,
              [scriptsKey]: file,
              [CHILD_RPC.bootstrapEnv]: options.env?.[CHILD_RPC.bootstrapEnv],
            },
          },
        );
        child.kill = () => false;
        return child;
      },
      async () => [],
    );
}

function simulatedChild(clock: Clock, scripts: ReadonlyMap<number, RunScript>): StartChild {
  return (input) => {
    const child = transcriptChild(input);
    const id = replayId(input.first);
    const script = scripts.get(id);
    const from = clock.now();
    const ms = script?.ms ?? 0;
    const steps = script?.toolUses ?? 0;
    child.start();
    for (let step = 1; step <= steps; step += 1) {
      clock.schedule(
        from + (ms * step) / (steps + 1),
        () => {
          child.take();
        },
        -1,
      );
    }
    clock.schedule(
      from + ms,
      () => {
        const outcome = outcomeOf(id, script);
        if (outcome.state === "answered") {
          child.take();
        }
        child.end(outcome);
      },
      0,
    );
    return child.run;
  };
}

function replayChildren(
  root: string,
  plan: Plan,
  clock: Clock,
  given: Set<number>,
  pi: Pi | undefined,
  limit: number,
) {
  const scripts = new Map(plan.scripts.map((script) => [script.id, script]));
  const callers = new Map<string, StartChildInput>();
  const launches = new Map<string, Launch>();
  const launched = new Set<number>();
  const count = { runs: 0, extraRuns: 0, peak: 0, capRefusals: 0 };
  let live = 0;
  const launch = pi === undefined ? simulatedChild(clock, scripts) : piChild(root, pi, plan);
  const start: StartChild = (input) => {
    if (callers.size >= limit) {
      count.capRefusals += 1;
      throw new Error(`Replay would start more than ${limit} Pi children`);
    }
    const run = launch(input);
    const id = replayId(input.first);
    const script = scripts.get(id);
    const counted = Number((script?.ms ?? 0) > 0);
    count[script === undefined ? "extraRuns" : "runs"] += 1;
    live += counted;
    count.peak = Math.max(count.peak, live);
    callers.set(input.agent.name, input);
    launches.set(input.bootstrap.run, { first: marker(id), outcome: outcomeOf(id, script) });
    launched.add(id);
    given.add(id);
    void run.exited.then(() => {
      live -= counted;
      callers.delete(input.agent.name);
      return undefined;
    });
    return {
      ...run,
      steer(message) {
        given.add(replayId(message.text));
        run.steer(message);
      },
    };
  };
  return { start, callers, launches, launched, count, limit };
}

function marked({ id, call, sender }: Plan["steps"][number]) {
  const text = marker(id);
  if (call.action === "spawn") {
    const body = text + call.args.task;
    return {
      args: { ...call.args, task: body },
      message: { text, body, from: sender, to: call.args.name, wait: call.args.wait === true },
    };
  }
  if (call.action === "send") {
    const body = text + call.args.message;
    return {
      args: { ...call.args, message: body },
      message: { text, body, from: sender, to: call.args.to, wait: call.args.wait === true },
    };
  }
  return { args: call.args, message: undefined };
}

function siblingSend(
  caller: StartChildInput | undefined,
  message: Sent | undefined,
): Promise<ToolAnswer<"send">> | undefined {
  if (caller === undefined || message?.body === undefined) {
    return undefined;
  }
  return caller
    .onRequest(
      { action: "send", args: { to: message.to, message: message.body } },
      new AbortController().signal,
    )
    .then((answer) => {
      if ("error" in answer) {
        throw new Error(answer.error);
      }
      if (answer.action !== "send") {
        throw new Error("Replay got the wrong child response");
      }
      return answer.answer;
    });
}

function callsFor(plan: Plan, parent: Parent, callers: ReadonlyMap<string, StartChildInput>) {
  const started = new Set(
    plan.steps.flatMap(({ call }) => (call.action === "spawn" ? [call.args.name] : [])),
  );
  const sent: Array<Sent> = [];
  const refused: Array<number> = [];
  const calls = new Set<Promise<void>>();
  const waits = new Set<Promise<void>>();
  const unsent = new Set<number>();
  const skipped = new Set<number>();
  const skips: Array<Skip> = [];
  const count = { noTarget: 0, noSender: 0 };

  function track(id: number, result: Promise<unknown>, message?: Sent) {
    const wait = message?.wait === true;
    const group = wait ? waits : calls;
    if (message !== undefined) {
      sent.push(message);
    }
    if (wait) {
      unsent.add(id);
    }
    const done = result
      .then((got) => {
        if (message !== undefined) {
          message.ok = true;
          message.got = got;
        }
        return undefined;
      })
      .catch(() => {
        if (message !== undefined) {
          message.ok = false;
        }
        refused.push(id);
      })
      .finally(() => {
        group.delete(done);
        unsent.delete(id);
      });
    group.add(done);
  }

  function dispatch(step: Plan["steps"][number]) {
    const { id, call, sender } = step;
    const { args, message } = marked(step);
    const target = "name" in args ? args.name : message?.to;
    if (target !== "main" && target !== undefined && !started.has(target)) {
      recordSkip(step, "noTarget");
      return;
    }
    if (sender === "main") {
      track(id, parent.call(call.action, args), message);
      return;
    }
    const result = call.action === "send" ? siblingSend(callers.get(sender), message) : undefined;
    if (result === undefined) {
      recordSkip(step, "noSender");
      return;
    }
    track(id, result, message);
  }
  function recordSkip({ id, call }: Plan["steps"][number], reason: Skip["reason"]) {
    count[reason] += 1;
    skips.push({ id, action: call.action, reason });
    skipped.add(id);
  }
  return { dispatch, calls, waits, unsent, sent, refused, count, skipped, skips };
}

type Calls = ReturnType<typeof callsFor>;
type Children = ReturnType<typeof replayChildren>;

async function advance(
  parent: Parent,
  main: () => Promise<void>,
  calls: Calls,
  children: Children,
  given: ReadonlySet<number>,
) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    await setImmediate();
    for (const id of calls.unsent) {
      if (given.has(id)) {
        calls.unsent.delete(id);
      }
    }
    if (calls.calls.size + calls.unsent.size === 0) {
      const listed = decodeList(await parent.call("list", { archived: true })).agents;
      const working = listed.filter((agent) => agent.state === "working");
      if (
        working.length === children.callers.size &&
        working.every(({ name }) => children.callers.has(name))
      ) {
        return main();
      }
    }
  }
  throw new Error("Simulated replay did not reach its next virtual step");
}

function accepting(ids: Map<string, string>): typeof openStore {
  return (file, owner, lost) => {
    const store = openStore(file, owner, lost);
    return {
      ...store,
      commit(next) {
        store.commit(next);
        for (const { text, id } of next.messages) {
          const key = inputMarker(text);
          if (key !== undefined && !ids.has(key)) {
            ids.set(key, id);
          }
        }
      },
    };
  };
}

const read = (file: string) =>
  existsSync(file) ? decodeState(readFileSync(file, "utf8")) : { agents: [], messages: [] };

async function drain(
  file: string,
  main: () => Promise<void>,
  calls: Calls,
  children: Children,
  real: boolean,
) {
  const deadline = Date.now() + (real ? 240_000 : 20_000);
  for (;;) {
    await main();
    const saved = read(file);
    const pending =
      calls.calls.size + calls.waits.size + children.callers.size + saved.messages.length;
    if (pending === 0) {
      return { saved, pending };
    }
    if (Date.now() > deadline) {
      return { saved, pending };
    }
    await setTimeout(real ? 100 : 5);
  }
}

function workloadDefects(
  plan: Plan,
  root: string,
  children: Children,
  calls: Calls,
  agents: number,
  real: boolean,
) {
  const folder = join(root, "subagents");
  const files = (existsSync(folder) ? readdirSync(folder) : []).filter((name) =>
    name.endsWith(".jsonl"),
  ).length;
  const defects = calls.refused.map((id) => `call ${id} was refused`);
  const { capRefusals } = children.count;
  if (capRefusals > 0) {
    defects.push(
      `invalid run: the ${children.limit}-process limit refused ${capRefusals} launches`,
    );
  }
  if (files !== agents) {
    defects.push(`${files} transcripts for ${agents} agents`);
  }
  const peak = nominalPeak(plan.scripts);
  if (!real && children.count.peak !== peak) {
    defects.push(`peak ${children.count.peak}, not ${peak}`);
  }
  for (const { id } of plan.scripts) {
    if (!children.launched.has(id) && !calls.skipped.has(id)) {
      defects.push(`${marker(id)}: scripted run did not launch`);
    }
  }
  return defects;
}

export async function replay(
  plan: Plan,
  scratch: string,
  pi?: { cli: ReadonlyArray<string>; scale: number },
  simulatedLimit = Infinity,
) {
  const root = mkdtempSync(join(scratch, "replay-"));
  const began = performance.now();
  const s = { ...state(`replay-${plan.session}`), file: join(root, "parent.jsonl") };
  const clock = replayClock(pi?.scale);
  const given = new Set<number>();
  const ids = new Map<string, string>();
  const child = replayChildren(
    root,
    plan,
    clock,
    given,
    pi,
    pi === undefined ? simulatedLimit : piChildLimit,
  );
  const parent = await host(s, {
    start: child.start,
    sessions: childSessions,
    openStore: accepting(ids),
  });
  await parent.emit("session_start", { reason: "startup" });
  const calls = callsFor(plan, parent, child.callers);
  const main = async () => {
    if (!s.idle) {
      await parent.settle(false);
    }
  };
  try {
    for (const step of plan.steps) {
      clock.schedule(step.at, () => {
        calls.dispatch(step);
      });
    }
    await clock.run(
      pi === undefined ? async () => advance(parent, main, calls, child, given) : main,
    );
    const file = stateFile(s.file, s.owner);
    const { saved, pending } = await drain(file, main, calls, child, pi !== undefined);
    const sent = calls.sent.map((message) => ({ ...message, id: ids.get(message.text) }));
    const { defects, ...score } = scoreReplay(
      sent,
      child.launches,
      saved.agents,
      { conversation: s.owner, entries: s.entries, leaf: s.leaf },
      pi !== undefined,
    );
    return {
      session: plan.session,
      sent: sent.length,
      agents: saved.agents.length,
      ...child.count,
      ...calls.count,
      skipped: calls.skips.length,
      skips: calls.skips,
      stateBytes: statSync(file, { throwIfNoEntry: false })?.size ?? 0,
      notices: parent.notifications.length,
      ms: Math.round(performance.now() - began),
      ...score,
      defects: [
        ...defects,
        ...workloadDefects(plan, root, child, calls, saved.agents.length, pi !== undefined),
        ...(pending === 0 ? [] : [`${pending} obligations or processes still pending`]),
      ],
    };
  } finally {
    await parent.emit("session_shutdown", { reason: "quit" });
    rmSync(root, { recursive: true, force: true });
  }
}
