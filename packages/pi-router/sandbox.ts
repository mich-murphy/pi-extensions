import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { Effect, Option, Schema, Semaphore } from "effect";
import { nodeEvenWhenPiIsBunCompiled } from "../shared/node-runtime.ts";
import { RULE_CPU_MS, RULE_WALL_MS } from "./contract.ts";
import type { RuleCall, RuleRun, RunRule } from "./contract.ts";

const MAX_RUNNING_CHILDREN = 4;
const STDERR_LIMIT = 500;
const STARTUP_LIMIT_MS = 5000;
const KERNEL_CPU_LIMIT_SECONDS = Math.ceil((STARTUP_LIMIT_MS + RULE_WALL_MS) / 1000);
const STOP_EVEN_IF_PI_IS_KILLED = `ulimit -t ${KERNEL_CPU_LIMIT_SECONDS} && exec "$0" "$@"`;

const childScript = fileURLToPath(new URL("./rule-child.ts", import.meta.url));
const trustedDirectoryBecauseBunRunsPreloadsFromCwd = fileURLToPath(new URL(".", import.meta.url));

const ChildReply = Schema.Union([
  Schema.Struct({ step: Schema.Literals(["started", "ready"]) }),
  Schema.Struct({ step: Schema.Literal("loaded"), loadMs: Schema.Number }),
  Schema.Struct({
    step: Schema.Literal("returned"),
    json: Schema.String,
    runMs: Schema.Number,
  }),
  Schema.Struct({ step: Schema.Literal("failed"), message: Schema.String }),
]);

const decodeReply = Schema.decodeUnknownOption(ChildReply);

export type RuleJob = {
  readonly source: string;
  readonly method: RuleCall["method"];
  readonly argsJson: string;
  readonly cpuMs: number;
};

const aborted: RuleRun = { ok: false, phase: "aborted", message: "The request was cancelled." };

function describeJob(source: string, call: RuleCall): RuleJob {
  const args = call.method === "afterClassify" ? [call.input, call.classification] : [call.input];

  return { source, method: call.method, argsJson: JSON.stringify(args), cpuMs: RULE_CPU_MS };
}

function startChild(): ChildProcess {
  const { executable, env } = nodeEvenWhenPiIsBunCompiled();

  return spawn("/bin/sh", ["-c", STOP_EVEN_IF_PI_IS_KILLED, executable, childScript], {
    cwd: trustedDirectoryBecauseBunRunsPreloadsFromCwd,
    env,
    serialization: "json",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
}

function readResult(
  json: string,
  timings: { readonly loadMs: number; readonly runMs: number },
): RuleRun {
  try {
    const value: unknown = JSON.parse(json);

    return { ok: true, value, ...timings };
  } catch {
    return { ok: false, phase: "execute", message: "The rule's result can't be read as JSON." };
  }
}

async function runInChild(
  child: ChildProcess,
  job: RuleJob,
  signal: AbortSignal | undefined,
): Promise<RuleRun> {
  const { promise, resolve } = Promise.withResolvers<RuleRun>();
  let phase: "setup" | "load" | "execute" = "setup";
  let loadMs = 0;
  let stderr = "";

  function fail(message: string): void {
    resolve({ ok: false, phase, message });
  }

  function onAbort(): void {
    resolve(aborted);
  }

  function onReply(raw: unknown): void {
    const reply = Option.getOrUndefined(decodeReply(raw));

    switch (reply?.step) {
      case "started": {
        child.send(job);
        break;
      }
      case "ready": {
        clearTimeout(timer);
        timer = setTimeout(() => {
          fail(`The rule ran for longer than ${RULE_WALL_MS} ms.`);
        }, RULE_WALL_MS);
        phase = "load";
        child.send("load");
        break;
      }
      case "loaded": {
        ({ loadMs } = reply);
        phase = "execute";
        child.send("run");
        break;
      }
      case "returned": {
        resolve(readResult(reply.json, { loadMs, runMs: reply.runMs }));
        break;
      }
      case "failed": {
        fail(reply.message);
        break;
      }
      case undefined: {
        fail("The sandbox sent a reply that can't be read.");
        break;
      }
    }
  }

  let timer = setTimeout(() => {
    fail(`The sandbox didn't start within ${STARTUP_LIMIT_MS} ms.`);
  }, STARTUP_LIMIT_MS);

  child.on("message", onReply);
  child.on("error", (error) => {
    fail(`The sandbox failed: ${error.message}`);
  });
  child.stderr?.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(0, STDERR_LIMIT);
  });
  child.on("close", (code, exitSignal) => {
    const output = replaceControlCharacters(stderr).trim();
    const cause = exitSignal ?? `exit code ${code}`;
    fail(`The sandbox stopped early (${cause})${output === "" ? "." : `: ${output}`}`);
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    child.off("message", onReply);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function killAndWaitForExit(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const { promise, resolve } = Promise.withResolvers<unknown>();
  child.once("exit", resolve);
  child.kill("SIGKILL");
  await promise;
}

const runningChildren = new Set<ChildProcess>();

function killRunningChildren(): void {
  for (const child of runningChildren) {
    child.kill("SIGKILL");
  }
}

function killWhenPiExits(child: ChildProcess): void {
  if (runningChildren.size === 0) {
    process.on("exit", killRunningChildren);
  }

  runningChildren.add(child);
}

function forgetExitedChild(child: ChildProcess): void {
  runningChildren.delete(child);

  if (runningChildren.size === 0) {
    process.off("exit", killRunningChildren);
  }
}

async function runInNewChild(
  source: string,
  call: RuleCall,
  signal: AbortSignal | undefined,
): Promise<RuleRun> {
  const job = describeJob(source, call);
  let child: ChildProcess;

  try {
    child = startChild();
  } catch (error) {
    return { ok: false, phase: "setup", message: `The sandbox didn't start: ${String(error)}` };
  }

  killWhenPiExits(child);

  try {
    return await runInChild(child, job, signal);
  } finally {
    await killAndWaitForExit(child);
    forgetExitedChild(child);
  }
}

const childSlots = Semaphore.makeUnsafe(MAX_RUNNING_CHILDREN);

export const runRule: RunRule = async (source, call, signal) => {
  const untilChildExits = Effect.uninterruptible(
    Effect.promise(async () => runInNewChild(source, call, signal)),
  );

  try {
    return await Effect.runPromise(childSlots.withPermit(untilChildExits), { signal });
  } catch (error) {
    if (signal?.aborted === true) {
      return aborted;
    }

    throw error;
  }
};
