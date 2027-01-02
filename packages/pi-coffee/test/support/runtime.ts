import type { CustomEntry, ExtensionContext } from "@earendil-works/pi-coding-agent";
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
  delayedExit = false,
  spawnCaffeinate,
}: {
  platform?: NodeJS.Platform;
  rows?: Array<CustomEntry>;
  sessionId?: string;
  hasUI?: boolean;
  appendError?: Error;
  delayedExit?: boolean;
  spawnCaffeinate?: CoffeeDependencies["spawnCaffeinate"];
} = {}) {
  const children: Array<ReturnType<typeof childDouble>> = [];
  const notices: Array<[string, string | undefined]> = [];
  const writes: Array<[string, unknown]> = [];
  const handlers: Partial<
    Record<keyof CoffeeHandlers | "session_before_compact" | "agent_end", () => void>
  > = {};
  const commands = new Map<string, Parameters<CoffeeRegistration["registerCommand"]>[1]>();
  let stale = false;
  const ctx: CoffeeContext & Pick<ExtensionContext, "isIdle"> = {
    get hasUI() {
      if (stale) {
        throw new Error("session replaced");
      }
      return hasUI;
    },
    isIdle: () => {
      throw new Error("Coffee should not check whether Pi is idle");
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
      handlers[name] = () => {
        void handler({ type: name }, ctx);
      };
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
        child.exitOnStop = !delayedExit;
        children.push(child);
        return child;
      }),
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
    register: () => {
      registerCoffee(pi, deps);
    },
    invalidate: () => {
      stale = true;
    },
    event: (type: keyof typeof handlers): void => {
      handlers[type]?.();
    },
    command: async (args: string) => {
      const command = commands.get("coffee");
      if (!command) {
        throw new Error("coffee command not registered");
      }
      return command.handler(args, ctx);
    },
    close: (): void => {
      handlers.session_shutdown?.();
    },
  };
}

function childDouble(args: ReadonlyArray<string>) {
  type Child = ReturnType<CoffeeDependencies["spawnCaffeinate"]>;
  let deliver: Parameters<Child["onNotice"]>[0] | undefined;
  const child = {
    args,
    stops: 0,
    live: true,
    exitOnStop: true,
    onNotice: (listener: Parameters<Child["onNotice"]>[0]) => {
      deliver = listener;
    },
    emit: (notice: Parameters<NonNullable<typeof deliver>>[0]) => {
      if (notice._tag === "exited" || notice.error.operation === "start") {
        child.live = false;
      }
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
