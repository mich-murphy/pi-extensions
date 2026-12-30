import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { vi } from "vitest";
import { startChild } from "../../child-process.ts";
import type { Endpoint, RunOutcome, SavedAgent } from "../../contract.ts";
import { turn } from "../fixtures/coordinator-host.ts";
import type { Inbox } from "../fixtures/delivery-oracle.ts";
import { identifiedInputs } from "./run-observation.ts";
import { lifecycleHarness } from "./settlement-case.ts";

class NoPid extends ChildProcess {
  override readonly stdin = new PassThrough();
  override readonly stdout = new PassThrough();
  override readonly stderr = new PassThrough();
  override readonly stdio: ChildProcessWithoutNullStreams["stdio"] = [
    this.stdin,
    this.stdout,
    this.stderr,
    null,
    null,
  ];
}

export const answer = (text: string) => ({ state: "answered", text }) as const;
export const advance = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await turn();
};
export const nextTimer = async () => {
  await vi.advanceTimersToNextTimerAsync();
  await turn();
};

type Receipt = { text: string; id?: string; done: boolean; got?: unknown };

function observe(text: string, call: Promise<unknown>) {
  const receipt: Receipt = { text, done: false };
  void call.then(
    (got) => {
      receipt.done = true;
      receipt.got = got;
      return got;
    },
    (error: unknown) => {
      receipt.done = true;
      receipt.got = { rejected: String(error) };
    },
  );
  return receipt;
}

function board(f: ReturnType<typeof lifecycleHarness>) {
  const handles = new Map<string, string>();
  const main: Array<ReturnType<typeof f.deliver>[number]> = [];
  let serial = 0;
  function agent(handle: string): SavedAgent {
    const found = f.saved().agents.find(({ conversation }) => conversation === handles.get(handle));
    assert(found !== undefined, `missing helper ${handle}`);
    return found;
  }
  const run = (handle: string) =>
    f.runs.findLast(
      ({ input }) =>
        input.agent.conversation === agent(handle).conversation &&
        input.bootstrap.run === agent(handle).run?.id,
    );
  function inspect(handle: string) {
    return identifiedInputs(agent(handle).sessionFile, f.reserved);
  }
  async function accepted(receipt: Receipt) {
    const until = Date.now() + 1000;
    while (!f.ids.has(receipt.text) && !receipt.done && Date.now() < until) {
      await turn();
    }
    const id = f.ids.get(receipt.text);
    assert(id !== undefined, `${receipt.text} not accepted`);
    receipt.id = id;
    await turn();
    return { ...receipt, observed: receipt, id };
  }
  async function spawn(
    handle: string,
    opts: { name?: string; wait?: boolean; once?: boolean } = {},
  ) {
    const previous = new Set(f.saved().agents.map(({ conversation }) => conversation));
    const task = `Q#${++serial};`;
    const receipt = await accepted(
      observe(
        task,
        f.call("spawn", {
          name: opts.name ?? handle,
          task,
          wait: opts.wait === true,
          once: opts.once === true,
        }),
      ),
    );
    const created = f.saved().agents.find(({ conversation }) => !previous.has(conversation));
    assert(created !== undefined, `no new conversation for ${handle}`);
    handles.set(handle, created.conversation);
    return receipt;
  }
  async function send(to: string, wait = false, from?: string) {
    const text = `Q#${++serial};`;
    const args = { to, message: text, wait };
    const source = from === undefined ? undefined : agent(from);
    const endpoint: Endpoint | undefined =
      source === undefined
        ? undefined
        : { kind: "subagent", name: source.name, conversation: source.conversation };
    return accepted(
      observe(text, endpoint === undefined ? f.call("send", args) : f.callFrom(endpoint, args)),
    );
  }
  function begin(handle: string) {
    const child = run(handle);
    if (child?.live() === true) {
      child.start();
    }
    return child;
  }
  async function end(handle: string, outcome: RunOutcome, take = true) {
    const child = begin(handle);
    assert(child !== undefined && child.live(), `no live run to end for ${handle}`);
    if (take) {
      child.take();
    }
    child.end(outcome);
    await turn();
  }
  async function stop(handle: string, policy: "quiet" | "user" = "quiet", archive = false) {
    const helper = agent(handle);
    const stopped =
      policy === "quiet"
        ? f.call("stop", { name: helper.name, archive })
        : f.stopFromView(helper.conversation, archive);
    return stopped.then(
      () => true,
      () => false,
    );
  }
  function inboxes() {
    main.push(...f.deliver());
    const inbox = new Map<string, Inbox>([["main", { conversation: "owner", entries: main }]]);
    for (const [handle, conversation] of handles) {
      inbox.set(conversation, { conversation, name: agent(handle).name, entries: inspect(handle) });
    }
    return inbox;
  }
  function counts(handle: string) {
    const { conversation } = agent(handle);
    return {
      reserved: [...f.reserved.values()].filter((item) => item.conversation === conversation)
        .length,
      relocated: f.relocationAttempts.get(conversation) ?? 0,
      started: f.runs.filter(({ input }) => input.agent.conversation === conversation).length,
    };
  }
  return { f, agent, run, spawn, send, begin, end, stop, counts, inspect, inboxes };
}

export async function withBoard<T>(exercise: (scenario: ReturnType<typeof board>) => Promise<T>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dir = mkdtempSync(join(tmpdir(), "subagents-section15-"));
  const f = lifecycleHarness(dir, (input) =>
    startChild(new URL("../../index.ts", import.meta.url), input, () => {
      const child = new NoPid();
      queueMicrotask(() => child.emit("error", new Error("ENOENT synthetic no-PID launch")));
      return child;
    }),
  );
  try {
    return await exercise(board(f));
  } finally {
    f.rejectSaves(0);
    await f.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
}

export type Board = Parameters<Parameters<typeof withBoard>[0]>[0];
