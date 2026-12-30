import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import type {
  CoffeeContext,
  CoffeeDependencies,
  CoffeeHandlers,
  CoffeeRegistration,
} from "../../coffee-lifecycle";
import { registerCoffee } from "../../coffee-lifecycle";

export function runtime({
  platform = "darwin",
  rows = [],
  sessionId = "session-a",
  hasUI = true,
  appendError,
  spawnCaffeinate,
}: {
  platform?: NodeJS.Platform;
  rows?: Array<CustomEntry>;
  sessionId?: string;
  hasUI?: boolean;
  appendError?: Error;
  spawnCaffeinate?: CoffeeDependencies["spawnCaffeinate"];
} = {}) {
  const children: Array<ReturnType<typeof childDouble>> = [];
  const watches: Array<{ ms: number; tick: () => void; cancellations: number }> = [];
  const notices: Array<[string, string | undefined]> = [];
  const writes: Array<[string, unknown]> = [];
  const handlers: Partial<CoffeeHandlers> = {};
  const commands = new Map<string, Parameters<CoffeeRegistration["registerCommand"]>[1]>();
  let idle: boolean | Error = false;
  const ctx: CoffeeContext = {
    hasUI,
    isIdle: () => {
      if (idle instanceof Error) {
        throw idle;
      }
      return idle;
    },
    sessionManager: { getEntries: () => rows, getSessionId: () => sessionId },
    ui: {
      notify: (message, level) => {
        notices.push([message, level]);
      },
    },
  };
  const pi: CoffeeRegistration = {
    on: <K extends keyof CoffeeHandlers>(name: K, handler: CoffeeHandlers[K]) => {
      handlers[name] = handler;
    },
    registerCommand: (name, command) => {
      commands.set(name, command);
    },
    appendEntry: (type, data) => {
      if (appendError) {
        throw appendError;
      }
      writes.push([type, data]);
    },
  };
  const deps: CoffeeDependencies = {
    platform,
    processIdCaffeinateExitsWith: 9876,
    spawnCaffeinate:
      spawnCaffeinate ??
      ((args) => {
        const child = childDouble(args);
        children.push(child);
        return child;
      }),
    every: (ms, tick) => {
      const watch = { ms, tick, cancellations: 0 };
      watches.push(watch);
      return () => {
        watch.cancellations += 1;
      };
    },
  };
  return {
    ctx,
    pi,
    deps,
    handlers,
    commands,
    notices,
    writes,
    children,
    watches,
    register: () => {
      registerCoffee(pi, deps);
    },
    idle: (value: boolean | Error) => {
      idle = value;
    },
    event: (type: keyof CoffeeHandlers): void => {
      switch (type) {
        case "agent_start": {
          void handlers.agent_start?.({ type }, ctx);
          break;
        }
        case "agent_settled": {
          void handlers.agent_settled?.({ type }, ctx);
          break;
        }
        case "session_before_compact": {
          void handlers.session_before_compact?.({ type }, ctx);
          break;
        }
        case "session_shutdown": {
          void handlers.session_shutdown?.({ type }, ctx);
          break;
        }
      }
    },
    command: async (args: string) => {
      const command = commands.get("coffee");
      if (!command) {
        throw new Error("coffee command not registered");
      }
      return command.handler(args, ctx);
    },
    activeWatches: () => watches.filter(({ cancellations }) => cancellations === 0),
    close: (): void => {
      void handlers.session_shutdown?.({ type: "session_shutdown" }, ctx);
    },
  };
}

function childDouble(args: ReadonlyArray<string>) {
  type Child = ReturnType<CoffeeDependencies["spawnCaffeinate"]>;
  let deliver: Parameters<Child["onNotice"]>[0] | undefined;
  const child = {
    args,
    stops: 0,
    exitOnStop: false,
    onNotice: (listener: Parameters<Child["onNotice"]>[0]) => {
      deliver = listener;
    },
    emit: (notice: Parameters<NonNullable<typeof deliver>>[0]) => {
      deliver?.(notice);
    },
    stop: () => {
      child.stops += 1;
      if (child.exitOnStop) {
        child.emit({ _tag: "exited", code: null, signal: "SIGTERM" });
      }
    },
  };
  return child;
}
