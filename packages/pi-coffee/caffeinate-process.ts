import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { CaffeinateProcessError } from "./coffee-lifecycle";
import type { CaffeinateNotice, CaffeinateProcess } from "./coffee-lifecycle";

function nodeSystemErrorAsFailureOrRethrow(
  operation: CaffeinateProcessError["operation"],
  cause: unknown,
): Extract<CaffeinateNotice, { _tag: "failed" }> {
  if (cause instanceof Error && "syscall" in cause && "code" in cause) {
    const error = new CaffeinateProcessError(operation, String(cause.code), cause);

    return { _tag: "failed", error };
  }

  throw cause;
}

export function caffeinateSpawner(
  command: string,
  killGraceMs: number,
  startChild: (
    file: string,
    args: ReadonlyArray<string>,
    options: SpawnOptions,
  ) => ChildProcess = spawn,
): (args: ReadonlyArray<string>) => CaffeinateProcess {
  return (args) => {
    let child: ChildProcess;

    try {
      child = startChild(command, [...args], { stdio: "ignore" });
    } catch (error) {
      const end = nodeSystemErrorAsFailureOrRethrow("start", error);

      return {
        onNotice: (listener) => {
          queueMicrotask(() => {
            listener(end);
          });
        },
        stop: () => undefined,
      };
    }

    child.unref();

    let stopping = false;
    const exited = () => child.exitCode !== null || child.signalCode !== null;

    return {
      onNotice: (listener) => {
        child.on("error", (cause) => {
          listener(
            nodeSystemErrorAsFailureOrRethrow(child.pid === undefined ? "start" : "stop", cause),
          );
        });
        child.once("exit", (code, signal) => {
          listener({ _tag: "exited", code, signal });
        });
      },
      stop: (report) => {
        if (stopping || exited()) {
          return;
        }
        stopping = true;
        const denied = (cause: Error) => {
          report?.(nodeSystemErrorAsFailureOrRethrow("stop", cause).error);
        };
        child.kill("SIGTERM");
        setTimeout(() => {
          if (exited()) {
            return;
          }
          child.once("error", denied);
          try {
            child.kill("SIGKILL");
          } finally {
            child.off("error", denied);
          }
        }, killGraceMs).unref();
      },
    };
  };
}
