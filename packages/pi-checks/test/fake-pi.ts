import { execFile } from "node:child_process";
import type { BoundaryResult, ExecOptions, ExecResult } from "@earendil-works/pi-coding-agent";
import { registerChecks } from "../checks";
import type { ChecksHandlers, ChecksRegistration } from "../checks";

type Command = Parameters<ChecksRegistration["registerCommand"]>[1];

export type Exec = ChecksRegistration["exec"];

const realExec: Exec = async (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, timeout: options.timeout, signal: options.signal, encoding: "utf8" },
      (error, stdout, stderr) => {
        let code = 0;

        if (error !== null) {
          code = typeof error.code === "number" ? error.code : 1;
        }
        resolve({
          stdout,
          stderr: stderr || (error?.message ?? ""),
          code,
          killed: error?.killed ?? false,
          truncated: false,
        });
      },
    );
  });

export function fakePi(options: {
  readonly cwd: string;
  readonly exec?: Exec;
  readonly trusted?: boolean;
}) {
  const handlers: Partial<ChecksHandlers> = {};
  const commands = new Map<string, Command>();
  const notifications: Array<string> = [];
  const calls: Array<{ command: string; args: Array<string>; options: ExecOptions }> = [];
  const exec = options.exec ?? realExec;
  let signal: AbortSignal | undefined;

  const api: ChecksRegistration = {
    on: <K extends keyof ChecksHandlers>(name: K, handler: ChecksHandlers[K]) => {
      handlers[name] = handler;
    },
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    exec: async (command, args, execOptions): Promise<ExecResult> => {
      calls.push({ command, args, options: execOptions });

      return exec(command, args, execOptions);
    },
  };

  registerChecks(api);

  const handler = <K extends keyof ChecksHandlers>(name: K): ChecksHandlers[K] => {
    const found = handlers[name];

    if (found === undefined) {
      throw new Error(`test setup: no ${name} handler`);
    }

    return found;
  };

  return {
    calls,
    notifications,
    sessionStart: () => {
      handler("session_start")();
    },
    tool: (toolName: string, path: unknown, isError = false) => {
      handler("tool_result")({ toolName, input: { path }, isError }, { cwd: options.cwd });
    },
    input: (source: "interactive" | "rpc" | "extension") => {
      handler("input")({ source });
    },
    setSignal: (next: AbortSignal | undefined) => {
      signal = next;
    },
    settle: async (
      outcome: "completed" | "aborted" | "error" = "completed",
    ): Promise<BoundaryResult | undefined> =>
      handler("agent_before_settle")(
        { outcome, entries: [] },
        { cwd: options.cwd, signal, isProjectTrusted: () => options.trusted ?? true },
      ),
    command: async (args: string) => {
      const command = commands.get("checks");

      if (command === undefined) {
        throw new Error("test setup: no checks command");
      }

      await command.handler(args, {
        ui: {
          notify: (message: string) => {
            notifications.push(message);
          },
        },
      });
    },
  };
}
