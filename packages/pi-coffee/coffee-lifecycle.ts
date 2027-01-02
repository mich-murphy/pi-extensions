import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { OnOffCommand } from "../shared/on-off-command.ts";
import type { SettingHost, SettingSession } from "../shared/session-setting.ts";
import { sessionToggle } from "../shared/session-toggle.ts";

export class CaffeinateProcessError extends Error {
  readonly _tag = "CaffeinateProcessError" as const;

  constructor(
    readonly operation: "start" | "stop",
    readonly code: string,
    cause: unknown,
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
};

export type CoffeeContext = Pick<ExtensionContext, "hasUI"> & {
  readonly sessionManager: SettingSession;
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
};

export type CoffeeHandlers = {
  [K in "agent_start" | "agent_settled" | "session_shutdown"]: (
    event: { readonly type: K },
    ctx: CoffeeContext,
  ) => void | Promise<void>;
};

export type CoffeeRegistration = SettingHost & {
  readonly registerCommand: (name: string, options: OnOffCommand<CoffeeContext>) => void;
  readonly on: <K extends keyof CoffeeHandlers>(name: K, handler: CoffeeHandlers[K]) => void;
};

function notify(ctx: CoffeeContext, message: string, level: "warning" | "error"): void {
  let ui: CoffeeContext["ui"] | undefined;
  try {
    ui = ctx.hasUI ? ctx.ui : undefined;
  } catch {
    return;
  }
  ui?.notify(message, level);
}

type Hold = {
  readonly release: () => void;
  stopping: boolean;
  next: CoffeeContext | undefined;
};

export function registerCoffee(pi: CoffeeRegistration, dependencies: CoffeeDependencies): void {
  const supported = dependencies.platform === "darwin";
  let current: Hold | undefined;
  let phase: "idle" | "running" | "lost" | "closed" = "idle";

  const hold = (ctx: CoffeeContext): void => {
    if (current !== undefined) {
      if (current.stopping) {
        current.next = ctx;
      }
      return;
    }

    const child = dependencies.spawnCaffeinate([
      "-i",
      "-s",
      "-w",
      String(dependencies.processIdCaffeinateExitsWith),
    ]);
    const reportStopFailure = (error: Readonly<CaffeinateProcessError>): void => {
      if (current === owned && phase !== "closed") {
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
          child.stop(reportStopFailure);
        }
      },
    };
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
        if (owned.next !== undefined) {
          hold(owned.next);
        }
        return;
      }
      phase = "lost";
      if (notice._tag === "failed") {
        notify(ctx, `Coffee: ${notice.error.message}`, "error");
        return;
      }
      const outcome = notice.signal
        ? `signal ${notice.signal}`
        : `exit code ${notice.code ?? "unknown"}`;
      notify(
        ctx,
        `Coffee: caffeinate stopped unexpectedly (${outcome}). Sleep is allowed until the next agent run.`,
        "warning",
      );
    });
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
      if (phase === "running") {
        hold(ctx);
      }
    },
    note: () => (supported ? "" : " Sleep prevention is unavailable: it works on macOS only."),
  });

  pi.registerCommand("coffee", toggle.command);

  if (!supported) {
    return;
  }

  pi.on("agent_start", (_event, ctx) => {
    if (phase === "closed") {
      return;
    }
    phase = "running";
    if (toggle.enabled(ctx.sessionManager)) {
      hold(ctx);
    }
  });
  pi.on("agent_settled", () => {
    if (phase !== "closed") {
      phase = "idle";
    }
    current?.release();
  });
  pi.on("session_shutdown", () => {
    phase = "closed";
    current?.release();
  });
}
