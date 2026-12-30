import { execFile, spawn } from "node:child_process";
import type {
  ChildProcessWithoutNullStreams,
  SpawnOptionsWithStdioTuple,
} from "node:child_process";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import {
  CHILD_REQUEST,
  CHILD_RESPONSE,
  CHILD_RPC,
  Refusal,
  isRefusal,
  STRICT,
  TEXT,
  TOOL_NAMES,
} from "./contract.ts";
import type {
  ChildRequest,
  ChildResponse,
  RunInput,
  StartChild,
  StartChildInput,
} from "./contract.ts";

const readyTimeout = 10_000;
const closeGrace = 2000;
const termGrace = 1000;
const killGrace = 2000;
const inventoryTimeout = 1000;
const exec = promisify(execFile);
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(CHILD_REQUEST));
const decodeResponse = Schema.decodeUnknownOption(CHILD_RESPONSE);
const decodeRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      id: Schema.optionalKey(Schema.String),
      success: Schema.optionalKey(Schema.Boolean),
      data: Schema.optionalKey(Schema.Unknown),
      method: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      placeholder: Schema.optionalKey(Schema.String),
      statusKey: Schema.optionalKey(Schema.String),
      statusText: Schema.optionalKey(Schema.String),
    }),
  ),
);
const responseData = Schema.Struct({ disposition: Schema.String });
const stateData = Schema.Struct({
  model: Schema.Struct({ provider: Schema.String, id: Schema.String }),
  sessionId: Schema.String,
  thinkingLevel: Schema.String,
});
const dialogMethods = new Set(["input", "editor", "confirm", "select"]);

const command = (name: string, value: object) => ({
  type: "prompt",
  message: `/${name} ${JSON.stringify(value)}`,
});

function invocation(args: Array<string>) {
  const [executable = "pi", entry] = process.argv;
  if (
    entry !== undefined &&
    !entry.startsWith("/$bunfs/") &&
    !/^[a-z]:[\\/]~BUN[\\/]/iu.test(entry) &&
    existsSync(entry)
  ) {
    return { executable, args: [entry, ...args] };
  }
  return {
    executable: /^(?:node|bun)(?:\.exe)?$/iu.test(basename(executable)) ? "pi" : executable,
    args,
  };
}

async function processTable() {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,pgid=,stat="], {
    timeout: inventoryTimeout,
    killSignal: "SIGKILL",
  });
  return stdout
    .trim()
    .split("\n")
    .map((row) => {
      const [pid, parent, group, state = ""] = row.trim().split(/\s+/u);
      return { pid: Number(pid), parent: Number(parent), group: Number(group), state };
    });
}

function killCommands(commands: Awaited<ReturnType<typeof processTable>>) {
  const failures: Array<unknown> = [];
  for (const { pid, group } of commands) {
    try {
      process.kill(group === pid ? -pid : pid, "SIGKILL");
    } catch (error) {
      if (errnoCode(error) !== "ESRCH") {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, "Could not stop every command of a subagent");
  }
}

async function killStuck(child: ChildProcessWithoutNullStreams, inventory: typeof processTable) {
  try {
    if (process.platform === "win32" || !child.kill("SIGSTOP")) {
      return;
    }
    const rows = await inventory();
    const stopped = rows.some(
      ({ pid, parent, state }) =>
        pid === child.pid && parent === process.pid && state.startsWith("T"),
    );
    if (stopped && child.exitCode === null && child.signalCode === null) {
      killCommands(
        rows.filter(({ parent, state }) => parent === child.pid && !state.startsWith("Z")),
      );
    }
  } finally {
    child.kill("SIGKILL");
  }
}

function readinessFailure(state: RpcRecord | undefined, agent: StartChildInput["agent"]) {
  if (
    state?.success !== true ||
    !Schema.is(stateData)(state.data) ||
    state.data.sessionId !== agent.conversation
  ) {
    return TEXT.failed(TEXT.childNotReady);
  }
  const { model, thinkingLevel } = state.data;
  const expected = agent.model;
  if (model.provider !== expected.provider || model.id !== expected.model) {
    return TEXT.modelNotSent(expected);
  }
  return thinkingLevel === expected.thinking
    ? undefined
    : TEXT.failed(TEXT.thinkingNotApplied(expected, thinkingLevel));
}

export function startChild(
  entry: URL,
  input: StartChildInput,
  launch: (
    executable: string,
    args: ReadonlyArray<string>,
    options: SpawnOptionsWithStdioTuple<"pipe", "pipe", "pipe">,
  ) => ChildProcessWithoutNullStreams = spawn,
  inventory = processTable,
): ReturnType<StartChild> {
  const model = input.agent.model;
  const invocationArgs = invocation([
    "--mode",
    "rpc",
    "--session",
    input.agent.sessionFile,
    "--model",
    `${model.provider}/${model.model}`,
    "--thinking",
    model.thinking,
    ...input.tools.rpcArgs,
    ...(input.projectApproval === "saved" ? [] : [`--${input.projectApproval}`]),
    "-e",
    fileURLToPath(entry),
  ]);
  const child = launch(invocationArgs.executable, invocationArgs.args, {
    cwd: input.cwd,
    detached: process.platform !== "win32",
    env: { ...process.env, [CHILD_RPC.bootstrapEnv]: JSON.stringify(input.bootstrap) },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const exited = Promise.withResolvers<string | undefined>();
  const started = Promise.withResolvers<boolean>();
  const cancelled = new AbortController();
  const allowed = new Set(input.bootstrap.allowedCallableTools);
  const waiting = new Map<string, (record?: RpcRecord) => void>();
  let queued: Array<RunInput> | undefined = [];
  let sequence = 0;
  let gone = false;
  let reason: string | undefined;
  let teardown: Promise<void> | undefined;
  const acknowledgements = new Map<string, (status?: string) => void>();
  let buffer = "";
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let timeoutReason: string | undefined;

  function write(record: object) {
    if (child.stdin.writable) {
      child.stdin.write(`${JSON.stringify(record)}\n`);
    }
  }

  async function request(record: object, id = String(++sequence)): Promise<RpcRecord | undefined> {
    if (teardown !== undefined || gone) {
      return undefined;
    }
    return new Promise((resolve) => {
      waiting.set(id, resolve);
      write({ ...record, id });
    });
  }

  function release() {
    queued = undefined;
    clearDeadline();
    started.resolve(false);
    cancelled.abort();
    for (const resolve of waiting.values()) {
      resolve();
    }
    waiting.clear();
  }

  async function exitWithin(ms: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, ms, false);
    });
    const done = await Promise.race([exited.promise.then(() => true), late]);
    clearTimeout(timer);
    return done;
  }

  async function shutDown() {
    child.stdin.end();
    if (await exitWithin(closeGrace)) {
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch (error) {
      input.error(error);
    }
    if (await exitWithin(termGrace)) {
      return;
    }
    const cleanup = await killStuck(child, inventory).catch((error: unknown) => ({ error }));
    if (!(await exitWithin(killGrace))) {
      throw new Refusal(TEXT.stopUnconfirmed);
    }
    if (cleanup !== undefined) {
      throw cleanup.error;
    }
  }

  function finish(why?: string) {
    if (teardown === undefined) {
      reason = why;
      release();
      teardown = shutDown();
      teardown.catch(input.error);
    }
  }

  function onExit() {
    gone = true;
    release();
    child.stdout.destroy();
    child.stderr.destroy();
    exited.resolve(reason);
  }

  function clearDeadline() {
    timeoutReason = undefined;
    clearTimeout(deadline);
  }

  function expect(why: string) {
    clearTimeout(deadline);
    timeoutReason = why;
    deadline = setTimeout(() => {
      finish(why);
    }, readyTimeout);
  }

  async function acknowledged(name: string, value: object) {
    const id = String(++sequence);
    const key = `${name}:${id}`;
    let status: string | undefined;
    acknowledgements.set(key, (next) => {
      status = next;
    });
    const response = await request(command(name, { id, value }), id);
    acknowledgements.delete(key);
    return response?.success === true ? status : undefined;
  }

  async function begin() {
    expect(TEXT.failed(TEXT.childNotReady));
    const state = await request({ type: "get_state" });
    if (cancelled.signal.aborted) {
      return;
    }
    const failure = readinessFailure(state, input.agent);
    if (failure !== undefined) {
      finish(failure);
      return;
    }
    const initial = queued ?? [];
    queued = undefined;
    reason = TEXT.batchRefused;
    expect(TEXT.batchRefused);
    const status = await acknowledged(CHILD_RPC.batchCommand, initial);
    if (cancelled.signal.aborted) {
      return;
    }
    if (status !== "ready") {
      finish(status === "write-failed" ? TEXT.startedWriteFailed : TEXT.batchRefused);
      return;
    }
    reason = undefined;
    expect(TEXT.failed("child Pi did not accept the prompt"));
    const response = await request({ type: "prompt", message: input.first });
    clearDeadline();
    if (response === undefined) {
      return;
    }
    if (
      response.success === true &&
      Schema.is(responseData)(response.data) &&
      response.data.disposition === "started"
    ) {
      started.resolve(true);
    } else {
      finish(TEXT.failed("child Pi did not start the prompt"));
    }
  }

  async function childRequest(id: string, query: ChildRequest) {
    let response: ChildResponse;
    try {
      const decoded = decodeResponse(await input.onRequest(query, cancelled.signal), STRICT);
      response =
        decoded._tag === "Some" &&
        ("error" in decoded.value || decoded.value.action === query.action)
          ? decoded.value
          : { error: TEXT.invalidChildRequest };
    } catch (error) {
      if (!isRefusal(error)) {
        input.error(error);
      }
      response = { error: isRefusal(error) ? error.message : TEXT.internal };
    }
    write({ type: "extension_ui_response", id, value: JSON.stringify(response) });
  }

  function handleDialog({ id, method, title, placeholder }: RpcRecord) {
    if (id === undefined || method === undefined || !dialogMethods.has(method)) {
      return;
    }
    if (method !== "input" || title !== CHILD_RPC.title || teardown !== undefined) {
      write({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    const decoded = decodeRequest(placeholder, STRICT);
    if (decoded._tag === "None" || !allowed.has(TOOL_NAMES[decoded.value.action])) {
      write({
        type: "extension_ui_response",
        id,
        value: JSON.stringify({ error: TEXT.invalidChildRequest }),
      });
      return;
    }
    void childRequest(id, decoded.value);
  }

  function handle(record: RpcRecord) {
    if (record.type === "response" && record.id !== undefined) {
      const resolve = waiting.get(record.id);
      waiting.delete(record.id);
      resolve?.(record);
    } else if (record.type === "compaction_start") {
      clearTimeout(deadline);
    } else if (record.type === "compaction_end" && timeoutReason !== undefined) {
      expect(timeoutReason);
    } else if (record.type === "extension_ui_request") {
      if (record.method === "setStatus" && record.statusKey !== undefined) {
        if (record.statusKey === CHILD_RPC.ended && record.statusText === input.bootstrap.run) {
          finish();
        } else {
          acknowledgements.get(record.statusKey)?.(record.statusText);
        }
      }
      handleDialog(record);
    }
  }

  child.stdin.on("error", () => {
    finish(TEXT.failed(TEXT.childExited));
  });
  child.stderr.resume();
  child.on("error", (error) => {
    input.error(error);
    if (child.pid === undefined) {
      reason ??= TEXT.failed(TEXT.notStarted);
      onExit();
    }
  });
  child.once("exit", onExit);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const decoded = decodeRecord(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      if (decoded._tag === "Some") {
        handle(decoded.value);
      }
      newline = buffer.indexOf("\n");
    }
  });
  void begin();

  return {
    exited: exited.promise,
    steer(message) {
      if (queued === undefined) {
        void started.promise.then(async (ready) =>
          ready ? request(command(CHILD_RPC.messageCommand, message)) : undefined,
        );
      } else {
        queued.push(message);
      }
    },
    async setModel(choice) {
      if (
        !(await started.promise) ||
        (await acknowledged(CHILD_RPC.modelCommand, choice)) !== "staged"
      ) {
        throw new Refusal(TEXT.modelNotOffered(choice, input.agent.conversation));
      }
    },
    async stop() {
      if (teardown === undefined) {
        write({ type: "clear_queue" });
        write({ type: "abort" });
      }
      finish();
      await teardown;
    },
  };
}

type RpcRecord = Extract<ReturnType<typeof decodeRecord>, { _tag: "Some" }>["value"];
