import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OnOffCommand } from "../shared/on-off-command";
import type { SettingHost, SettingSession } from "../shared/session-setting";
import { sessionToggle } from "../shared/session-toggle";

export class CaffeinateProcessError extends Error {
  readonly _tag = "CaffeinateProcessError" as const;

  constructor(
    readonly operation: "start" | "stop",
    readonly code: string,
    override readonly cause: unknown,
  ) {
    super(
      operation === "start" && code === "ENOENT"
        ? "/usr/bin/caffeinate was not found, so sleep prevention is unavailable."
        : `Could not ${operation} caffeinate (${["EAGAIN", "EACCES", "EPERM", "E2BIG", "ESRCH", "ENOMEM", "EMFILE", "ENFILE"].includes(code) ? code : "system error"}). ${operation === "start" ? "Sleep is allowed until the next agent run." : "It may keep the Mac awake until Pi exits."}`,
      { cause },
    );
    this.name = "CaffeinateProcessError";
  }
}

export type CaffeinateNotice =
  | {
      readonly _tag: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly _tag: "failed"; readonly error: Readonly<CaffeinateProcessError> };

export type CaffeinateProcess = {
  readonly onNotice: (listener: (notice: CaffeinateNotice) => void) => void;
  readonly stop: (onFailure?: (error: Readonly<CaffeinateProcessError>) => void) => void;
};

export type CoffeeDependencies = {
  readonly platform: NodeJS.Platform;
  readonly processIdCaffeinateExitsWith: number;
  readonly spawnCaffeinate: (args: ReadonlyArray<string>) => CaffeinateProcess;
  readonly every: (intervalMs: number, tick: () => void) => () => void;
};

export type CoffeeContext = Pick<ExtensionContext, "hasUI" | "isIdle"> & {
  readonly sessionManager: SettingSession;
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
};

export type CoffeeHandlers = {
  [K in "agent_start" | "agent_settled" | "session_before_compact" | "session_shutdown"]: (
    event: { readonly type: K },
    ctx: CoffeeContext,
  ) => void | Promise<void>;
};

export type CoffeeRegistration = {
  readonly registerCommand: (name: string, options: OnOffCommand<CoffeeContext>) => void;
  readonly appendEntry: SettingHost["appendEntry"];
  readonly on: {
    (name: "agent_start", handler: CoffeeHandlers["agent_start"]): void;
    (name: "agent_settled", handler: CoffeeHandlers["agent_settled"]): void;
    (name: "session_before_compact", handler: CoffeeHandlers["session_before_compact"]): void;
    (name: "session_shutdown", handler: CoffeeHandlers["session_shutdown"]): void;
  };
};

const IDLE_CHECK_INTERVAL_MS = 1000;
const UNEXPECTED_EXIT_RESTARTS = 1;

function readIdle(ctx: CoffeeContext): boolean | undefined {
  try {
    return ctx.isIdle();
  } catch {
    return undefined;
  }
}

function notify(ctx: CoffeeContext, message: string, level: "warning" | "error"): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
  }
}

type Hold = {
  readonly release: () => void;
  stopping: boolean;
  next: CoffeeContext | undefined;
};

export function registerCoffee(pi: CoffeeRegistration, dependencies: CoffeeDependencies): void {
  const supported = dependencies.platform === "darwin";
  let current: Hold | undefined;
  let closed = false;

  const hold = (ctx: CoffeeContext, restartsLeft: number): void => {
    const child = dependencies.spawnCaffeinate([
      "-i",
      "-s",
      "-w",
      String(dependencies.processIdCaffeinateExitsWith),
    ]);
    const reportStopFailure = (error: Readonly<CaffeinateProcessError>): void => {
      if (!closed && readIdle(ctx) !== undefined) {
        notify(ctx, `Coffee: ${error.message}`, "error");
      }
    };
    const owned: Hold = {
      stopping: false,
      next: undefined,
      release: () => {
        owned.next = undefined;
        if (!owned.stopping) {
          owned.stopping = true;
          cancelCheck();
          child.stop(reportStopFailure);
        }
      },
    };
    const { every } = dependencies;
    const cancelCheck = every(IDLE_CHECK_INTERVAL_MS, () => {
      if (current === owned && !owned.stopping && readIdle(ctx) !== false) {
        owned.release();
      }
    });
    current = owned;

    child.onNotice((notice) => {
      if (current !== owned) {
        return;
      }
      if (notice._tag === "failed" && notice.error.operation === "stop") {
        if (!owned.stopping) {
          reportStopFailure(notice.error);
        }
        return;
      }
      current = undefined;
      if (owned.stopping) {
        const { next } = owned;
        if (!closed && next !== undefined && readIdle(next) === false) {
          hold(next, UNEXPECTED_EXIT_RESTARTS);
        }
      } else {
        cancelCheck();
        if (shouldRestart(ctx, notice, restartsLeft)) {
          hold(ctx, restartsLeft - 1);
        }
      }
    });
  };

  const holdOnce = (ctx: CoffeeContext): void => {
    if (closed) {
      return;
    }
    if (current === undefined) {
      hold(ctx, UNEXPECTED_EXIT_RESTARTS);
    } else if (current.stopping) {
      current.next = ctx;
    }
  };

  const settings: SettingHost = supported ? pi : { appendEntry: () => undefined };
  const toggle = sessionToggle<CoffeeContext>(settings, {
    name: "coffee",
    label: "Coffee",
    description: "Turn sleep prevention while Pi works on or off for this session",
    changed: (enabled, ctx) => {
      if (!supported) {
        return;
      }
      if (!enabled) {
        current?.release();
        return;
      }
      const idle = readIdle(ctx);
      if (idle === false) {
        holdOnce(ctx);
      } else if (idle === undefined) {
        current?.release();
      }
    },
    note: () => (supported ? "" : " Sleep prevention is unavailable: it works on macOS only."),
  });

  pi.registerCommand("coffee", toggle.command);

  if (!supported) {
    return;
  }

  const start = (_event: unknown, ctx: CoffeeContext): void => {
    if (readIdle(ctx) !== undefined && toggle.enabled(ctx.sessionManager)) {
      holdOnce(ctx);
    }
  };
  pi.on("agent_start", start);
  pi.on("session_before_compact", start);
  pi.on("agent_settled", (_event, ctx) => {
    if (readIdle(ctx) !== false) {
      current?.release();
    }
  });
  pi.on("session_shutdown", () => {
    closed = true;
    current?.release();
  });
}

function shouldRestart(
  ctx: CoffeeContext,
  notice: CaffeinateNotice,
  restartsLeft: number,
): boolean {
  const idle = readIdle(ctx);
  if (idle === undefined) {
    return false;
  }
  if (notice._tag === "failed") {
    notify(ctx, `Coffee: ${notice.error.message}`, "error");
    return false;
  }
  if (idle) {
    return false;
  }

  const outcome = notice.signal
    ? `signal ${notice.signal}`
    : `exit code ${notice.code ?? "unknown"}`;
  const restart = restartsLeft > 0;
  notify(
    ctx,
    restart
      ? `Coffee: caffeinate stopped unexpectedly (${outcome}). Restarting it.`
      : `Coffee: caffeinate stopped again (${outcome}). Sleep is allowed until the next agent run.`,
    "warning",
  );
  return restart;
}
