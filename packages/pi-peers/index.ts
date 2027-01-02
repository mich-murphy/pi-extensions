import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionContext,
  RegisteredCommand,
  SessionCompactFailedEvent,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { isOneOf } from "../shared/is-one-of.ts";
import { setThemedStatus } from "../shared/themed-status.ts";
import type { ThemedStatusUi } from "../shared/themed-status.ts";
import { loadConfiguration, visibleText } from "./adapter/config.ts";
import type { Configuration } from "./adapter/config.ts";
import { connectLabel } from "./adapter/label.ts";
import { footerLine, footerStatus, statusSummary, statusText } from "./adapter/presentation.ts";
import type { FooterTheme, StatusState, StatusSummary } from "./adapter/presentation.ts";
import { createAdapterRuntime } from "./adapter/runtime.ts";
import type { AdapterSession } from "./adapter/session.ts";
import { registerTools } from "./adapter/tools.ts";
import type { ToolHost } from "./adapter/tools.ts";
import { freshId } from "./adapter/transport.ts";
import { hasResetTarget, readManaged, reloadManagedLauncher } from "./onboarding/backend.ts";
import type { SetupBackend } from "./onboarding/backend.ts";
import { doctor, doctorReport, doctorRowText, remoteStatus } from "./onboarding/doctor.ts";
import type { DoctorReport } from "./onboarding/doctor.ts";
import type { ManagedSetup } from "./onboarding/managed.ts";
import { dialogs, showReport } from "./onboarding/menu/dialogs.ts";
import type { DialogUI } from "./onboarding/menu/dialogs.ts";
import { reviewedAction } from "./onboarding/menu/forms.ts";
import type { ActionKind, Progress } from "./onboarding/menu/forms.ts";
import {
  outcomeLevel,
  outcomeLines,
  outcomeText,
  storedOutcome,
} from "./onboarding/menu/progress.ts";
import type { Outcome, Step } from "./onboarding/menu/progress.ts";
import { NotActiveError, refusalText } from "./onboarding/outcome.ts";
import { RefusalError, SETTINGS_CHANGED } from "./onboarding/refusal.ts";
import { NOTHING_TO_RESET } from "./onboarding/route.ts";
import type {
  ActivatePlan,
  Reconnect,
  Restart,
  RunningGateway,
  SetupRoute,
} from "./onboarding/route.ts";
import { prepareSetup, resetOutcome } from "./onboarding/setup.ts";

async function requireReviewedRecord(setup: ManagedSetup): Promise<void> {
  const agentDir = getAgentDir();
  const config = await loadConfiguration(agentDir);
  const record = config === undefined ? undefined : await readManaged(agentDir, config);
  if (!isDeepStrictEqual(record, setup)) {
    throw SETTINGS_CHANGED();
  }
}

const COMMANDS = [
  { value: "status", description: "Show whether peers is connected" },
  { value: "setup", description: "Set up or manage peers" },
  { value: "doctor", description: "Check the peers files and gateway (read-only)" },
  { value: "reconnect", description: "Retry connecting this Pi" },
  { value: "reset", description: "Disable peers for this agent directory" },
] as const;

const ACTIONS = COMMANDS.map((command) => command.value);

const STATE_VALUES: Record<StatusState, string> = {
  off: "Not set up",
  connected: "Connected",
  pending: "Activation pending",
  unavailable: "Unavailable",
  failed: "Setup failed",
};

const NOT_ENABLED = "not enabled (no user-agent pi-peers.json)";
const BUSY = "Peers is busy with another action. Try again when it finishes.";
const STALE = "This session ended. Start a new Pi session to use the saved settings.";
const START_TECHNICAL = "This Pi could not start its connection.";
const NOT_ACCEPTED = "The gateway did not accept this Pi. Nothing was sent twice.";
const STALE_TECHNICAL = "The session ended during reconnect.";

function reconnectNext(connected: boolean, after: StatusSummary): string {
  if (connected) {
    return after.next ?? "Open another Pi session to collaborate.";
  }

  return after.state === "off" && after.next !== undefined
    ? after.next
    : "Run /peers doctor to check the gateway.";
}

type Runtime = Awaited<ReturnType<typeof createAdapterRuntime>> & {
  readonly reviewedConfig: Configuration;
};

function checkIdleReplacement(ctx: PeersContext, previous: Runtime | undefined): void {
  if (previous !== undefined && !ctx.isIdle()) {
    throw new NotActiveError(
      "This Pi is busy and was not replaced. Start a new Pi session to use the saved settings.",
    );
  }
}

type Reconnected = {
  readonly connected: boolean;
  readonly technical: ReadonlyArray<string>;
  readonly refusal?: RefusalError;
};

function doctorLines(report: DoctorReport): Array<string> {
  return [
    ...report.rows.map((row) => doctorRowText(row)),
    ...(report.next === undefined ? [] : [`Next: ${report.next}`]),
    ...(report.technical.length === 0
      ? []
      : ["Technical details:", ...report.technical.map((line) => `  ${line}`)]),
  ];
}

export type PeersContext = Pick<ExtensionContext, "mode" | "hasUI" | "signal" | "isIdle"> & {
  readonly ui: Pick<ExtensionContext["ui"], "notify"> &
    Partial<DialogUI> &
    ThemedStatusUi & {
      readonly theme?: FooterTheme;
    };
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getCwd" | "getSessionId" | "getSessionName" | "getHeader"
  >;
};

function hasTerminalDialogs(ctx: PeersContext): ctx is PeersContext & { readonly ui: DialogUI } {
  return (
    ctx.mode === "tui" && ctx.hasUI && ctx.ui.select !== undefined && ctx.ui.input !== undefined
  );
}

export type PeersCommand = Omit<RegisteredCommand, "name" | "sourceInfo" | "handler"> & {
  handler: (args: string, context: PeersContext) => Promise<void>;
};

export type PeersEventPayloads = {
  session_start: { readonly type: "session_start" };
  session_shutdown: {
    readonly type: "session_shutdown";
    readonly reason?: SessionShutdownEvent["reason"];
  };
  message_end: { readonly type: "message_end" } & {
    message: Parameters<AdapterSession["observed"]>[0];
  };
  agent_before_settle: Pick<AgentBeforeSettleEvent, "entries" | "outcome" | "type">;
  agent_settled: Pick<AgentSettledEvent, "aborted" | "type">;
  session_tree: { readonly type: "session_tree" };
  session_compact: { readonly type: "session_compact" };
  session_compact_failed: Pick<SessionCompactFailedEvent, "aborted" | "type">;
};

export type PeersEvents = {
  [Name in keyof PeersEventPayloads]: (
    event: PeersEventPayloads[Name],
    context: PeersContext,
  ) => Name extends "agent_before_settle"
    ? AgentBeforeSettleEventResult | undefined
    : Promise<void> | void;
};

export type PeersHost = Pick<
  ExtensionAPI,
  "sendMessage" | "getActiveTools" | "registerEntryRenderer"
> &
  Partial<Pick<ExtensionAPI, "appendEntry">> &
  ToolHost & {
    registerCommand: (name: string, options: PeersCommand) => void;
    on: {
      (name: "session_start", handler: PeersEvents["session_start"]): void;
      (name: "session_shutdown", handler: PeersEvents["session_shutdown"]): void;
      (name: "message_end", handler: PeersEvents["message_end"]): void;
      (name: "agent_before_settle", handler: PeersEvents["agent_before_settle"]): void;
      (name: "agent_settled", handler: PeersEvents["agent_settled"]): void;
      (name: "session_tree", handler: PeersEvents["session_tree"]): void;
      (name: "session_compact", handler: PeersEvents["session_compact"]): void;
      (name: "session_compact_failed", handler: PeersEvents["session_compact_failed"]): void;
    };
  };

export default function registerCommunication(
  pi: PeersHost,
  testBackend?: {
    backend: SetupBackend;
    description: string;
    tailscale?: string;
    restart?: Restart;
    observe?: { consented: (action: string) => void };
    runtime?: typeof createAdapterRuntime;
  },
): void {
  let current: PeersContext | undefined;
  let owned: Runtime | undefined;
  let diagnostic = NOT_ENABLED;
  let generation = 0;
  let dialogLifetime = new AbortController();
  let revision = 0;
  let loading = 0;
  let showingProgress = false;
  let wakeHeldForRetry = false;
  const isOpen = (started: number): boolean =>
    started === generation && (started === 0 || current !== undefined);
  let running = 0;
  const busy = (): boolean => running > 0;

  const track = async <T>(work: () => Promise<T>): Promise<T> => {
    running += 1;
    revision += 1;

    try {
      return await work();
    } finally {
      running -= 1;
    }
  };

  const whileLoading = async <T>(ctx: PeersContext, work: () => Promise<T>): Promise<T> => {
    const opened = generation;
    loading += 1;
    ctx.ui.setStatus("peers-loading", "peers ⋯ checking setup");
    try {
      return await work();
    } finally {
      if (isOpen(opened)) {
        loading -= 1;
        if (loading === 0) {
          ctx.ui.setStatus("peers-loading", undefined);
        }
      }
    }
  };

  const ensureCurrent = (started: number): void => {
    if (!isOpen(started)) {
      throw new NotActiveError(STALE);
    }
  };

  const createRuntime = async (
    ctx: PeersContext,
    config: Configuration,
    setup: ManagedSetup | undefined,
    started: number,
    start = true,
  ): Promise<Runtime> => {
    const label = await connectLabel(config, ctx.sessionManager);
    ensureCurrent(started);

    const runtime = await (testBackend?.runtime ?? createAdapterRuntime)(
      { ...config, label },
      {
        machineId: config.machineId,
        sessionId: ctx.sessionManager.getSessionId(),
        runtimeNonce: freshId(),
      },
      pi,
      (publisher) =>
        isOpen(started) &&
        (publisher === undefined ? !wakeHeldForRetry : publisher === owned?.session)
          ? (current ?? ctx)
          : undefined,
      setup === undefined ? undefined : reloadManagedLauncher(getAgentDir(), config, setup),
      start,
    );

    return { ...runtime, reviewedConfig: config };
  };

  const claim = (runtime: Runtime, restoring = false): void => {
    owned = runtime;

    try {
      runtime.session.publishStatus(restoring);
    } catch {
      return undefined;
    }

    return undefined;
  };

  const restore = async (ctx: PeersContext, started: number): Promise<void> => {
    const config = await loadConfiguration(getAgentDir());
    ensureCurrent(started);

    if (config === undefined) {
      return;
    }

    const managed = await readManaged(getAgentDir(), config);
    ensureCurrent(started);
    const runtime = await createRuntime(ctx, config, managed, started);
    if (!isOpen(started)) {
      await runtime.dispose();
      throw new NotActiveError(STALE);
    }
    claim(runtime, true);
    diagnostic = "enabled";
  };

  registerTools(pi, () => owned?.session);
  pi.registerEntryRenderer("peers-report", (entry, _options, theme) => {
    const outcome = storedOutcome(entry.data);

    return outcome === undefined
      ? undefined
      : new Text(
          outcomeLines(outcome)
            .map((line, index) =>
              index === 0
                ? theme.fg(outcome.ok ? "accent" : "error", visibleText(line))
                : visibleText(line),
            )
            .join("\n"),
          1,
          0,
        );
  });
  pi.on("session_start", async (_event, ctx) => {
    current = ctx;
    const started = generation;

    try {
      await restore(ctx, started);
    } catch {
      if (generation !== started) {
        return;
      }

      diagnostic = "configuration or startup failed";
      setThemedStatus(ctx.ui, "peers", (theme) => footerLine("setup_failed", theme));
    }
  });
  pi.on("session_shutdown", async (event, ctx) => {
    generation += 1;
    dialogLifetime.abort();
    dialogLifetime = new AbortController();
    diagnostic = NOT_ENABLED;
    wakeHeldForRetry = false;
    const previous = owned;
    owned = undefined;
    current = undefined;
    try {
      if (loading > 0) {
        loading = 0;
        ctx.ui.setStatus("peers-loading", undefined);
      }
      if (showingProgress) {
        showingProgress = false;
        ctx.ui.setStatus("peers-progress", undefined);
      }
      if (event.reason === "reload") {
        setThemedStatus(ctx.ui, "peers", () => undefined);
      }
    } finally {
      await previous?.dispose();
    }
  });
  pi.on("message_end", (event) => {
    owned?.session.observed(event.message);
  });
  pi.on("agent_before_settle", (event, ctx) => {
    wakeHeldForRetry = event.outcome === "error" && (ctx.mode === "tui" || ctx.mode === "rpc");

    if (event.outcome === "aborted") {
      owned?.session.settled();
    }

    return wakeHeldForRetry ? undefined : owned?.session.beforeSettle(event);
  });
  pi.on("agent_settled", (event) => {
    wakeHeldForRetry &&= !event.aborted;

    if (event.aborted) {
      owned?.session.settled();
    } else {
      owned?.session.pumpSoon();
    }
  });
  pi.on("session_tree", () => {
    if (wakeHeldForRetry) {
      wakeHeldForRetry = false;
      owned?.session.settled();
    }
  });
  pi.on("session_compact", () => {
    owned?.session.afterCompaction();
  });
  pi.on("session_compact_failed", (event) => {
    if (!wakeHeldForRetry) {
      owned?.session.afterCompaction(event.aborted);
    }
  });

  const replaceRuntime = async (
    ctx: PeersContext,
    config: Configuration,
    setup: ManagedSetup,
    started: number,
  ): Promise<void> => {
    ensureCurrent(started);
    const previous = owned;
    checkIdleReplacement(ctx, previous);
    const runtime = await createRuntime(ctx, config, setup, started, false);

    try {
      ensureCurrent(started);
      await registered(runtime, started, setup);
      if (!isOpen(started) || owned !== previous) {
        throw new NotActiveError(STALE);
      }

      checkIdleReplacement(ctx, previous);
      claim(runtime);
    } catch (error) {
      await runtime.dispose();
      throw error;
    }

    await previous?.dispose();
    if (isOpen(started)) {
      diagnostic = "enabled";
    }
  };

  const activatePlan = (ctx: PeersContext): ActivatePlan => {
    const started = generation;

    return async (plan, setup, replace) => {
      if (owned !== undefined && replace !== true) {
        throw new NotActiveError(
          "This Pi still uses its earlier connection. Start a new Pi session to use the saved settings.",
        );
      }

      await replaceRuntime(ctx, plan.adapter, setup, started);
    };
  };

  const registered = async (
    runtime: Runtime,
    started: number,
    setup: ManagedSetup,
  ): Promise<void> => {
    const reviewedHash = setup.gatewaySha256;
    try {
      await runtime.session.reconnect(true, reviewedHash);
    } catch (error) {
      ensureCurrent(started);
      await requireReviewedRecord(setup);

      throw new Error(NOT_ACCEPTED, { cause: error });
    }

    ensureCurrent(started);
    if (runtime.session.client.registeredConfigSha256() !== reviewedHash) {
      throw new Error(NOT_ACCEPTED);
    }
  };

  const ensureRuntime = async (ctx: PeersContext, started: number): Promise<string | undefined> => {
    if (owned !== undefined) {
      return undefined;
    }

    try {
      await restore(ctx, started);

      return undefined;
    } catch {
      return generation === started ? START_TECHNICAL : STALE_TECHNICAL;
    }
  };

  const reconnectCurrent = async (ctx: PeersContext, fresh = false): Promise<Reconnected> => {
    const started = generation;
    const failure = await ensureRuntime(ctx, started);
    if (!isOpen(started)) {
      return { connected: false, technical: [STALE_TECHNICAL] };
    }
    const session = owned?.session;

    if (failure !== undefined || session === undefined) {
      return { connected: false, technical: failure === undefined ? [] : [failure] };
    }

    try {
      await session.reconnect(fresh);
    } catch (error) {
      return {
        connected: false,
        technical: [NOT_ACCEPTED],
        ...(error instanceof RefusalError ? { refusal: error } : null),
      };
    }

    if (generation !== started) {
      return { connected: false, technical: [STALE_TECHNICAL] };
    }

    return { connected: session.status().connected, technical: [] };
  };

  const liveStatus = () =>
    owned === undefined ? undefined : { ...owned.session.status(), heldForRetry: wakeHeldForRetry };
  const summary = () => statusSummary(liveStatus(), diagnostic);
  const liveLinks = () => owned?.session.linkStates() ?? [];

  const reconnectOutcome = async (ctx: PeersContext): Promise<Outcome> => {
    const { connected, technical, refusal } = await reconnectCurrent(ctx);
    const after = summary();

    return {
      ok: connected,
      headline: connected
        ? `✓ Reconnected — ${after.headline}`
        : `✗ Reconnect failed: ${after.headline.charAt(0).toLowerCase()}${after.headline.slice(1)}`,
      facts: after.rows,
      next: refusalText(refusal, reconnectNext(connected, after)),
      technical: [...technical, ...after.technical],
    };
  };

  const disable = async (started: number): Promise<void> => {
    if (!isOpen(started)) {
      return;
    }

    await owned?.dispose();
    if (isOpen(started)) {
      owned = undefined;
      diagnostic = "participation disabled";
    }
  };

  const footer = (ctx: PeersContext, outcome: Outcome, kind: ActionKind, saved: boolean) => {
    const configured = owned !== undefined;

    if (kind === "reconnect" && !configured) {
      return;
    }

    if (configured || outcome.ok || kind !== "setup" || !saved) {
      const status = owned?.session.status();
      setThemedStatus(ctx.ui, "peers", (theme) => footerStatus(status, configured, theme));
    } else {
      const state = outcome.headline.startsWith("!") ? "activation_pending" : "setup_failed";
      setThemedStatus(ctx.ui, "peers", (theme) => footerLine(state, theme));
    }
  };

  const reconnectGuarded = (ctx: PeersContext): Reconnect => {
    const started = generation;

    return async (fresh, reviewed) => {
      ensureCurrent(started);

      if (reviewed === undefined) {
        const source = owned === undefined ? "saved" : "current";
        const result = await reconnectCurrent(ctx, fresh);
        if (!result.connected) {
          throw new Error(NOT_ACCEPTED);
        }
        return source;
      }

      const runtime = owned;
      if (runtime === undefined || !isDeepStrictEqual(runtime.reviewedConfig, reviewed.config)) {
        await replaceRuntime(ctx, reviewed.config, reviewed.setup, started);
      } else {
        await registered(runtime, started, reviewed.setup);
      }
      return undefined;
    };
  };

  const runningGateway: RunningGateway = (socketPath) => {
    const session = owned?.session;

    const stillOpen = session?.client.connectionWitness();
    return session?.config.socketPath === socketPath && stillOpen !== undefined
      ? {
          machineId: session.peer.machineId,
          gatewaySha256: session.client.registeredConfigSha256(),
          stillOpen: () => owned?.session === session && stillOpen(),
        }
      : undefined;
  };

  const checkSetup = async (ctx: PeersContext, agentDir: string): Promise<SetupRoute> =>
    prepareSetup(agentDir, activatePlan(ctx), testBackend, reconnectGuarded(ctx), {
      running: runningGateway,
    });

  const openMenu = async (
    ctx: PeersContext & { readonly ui: DialogUI },
    start?: "setup" | "reset",
  ): Promise<void> => {
    const opened = generation;
    const reviewedRevision = revision;
    const signals = [dialogLifetime.signal, ...(ctx.signal === undefined ? [] : [ctx.signal])];
    const dialog = dialogs(ctx.ui, AbortSignal.any(signals));
    if (!dialog.active()) {
      return;
    }

    const agentDir = getAgentDir();
    const resettable = async () => hasResetTarget(agentDir).catch(() => true);
    const reset = reviewedAction(
      "Turn off peers",
      "Turning off",
      [
        "Turns peers off for new sessions and closes this Pi's connection. Keys and the gateway install are kept.",
        "Other open Pi sessions stay connected until they close.",
      ],
      async () => resetOutcome(agentDir, async () => disable(opened)),
      { kind: "reset" },
    );
    const reconnect = reviewedAction(
      "Reconnect",
      "Reconnecting",
      ["Retry connecting this Pi. It never restarts a shared gateway."],
      async () => reconnectOutcome(ctx),
      { kind: "reconnect" },
    );
    const step = (message: string): void => {
      if (isOpen(opened)) {
        showingProgress = true;
        ctx.ui.setStatus("peers-progress", `peers ⋯ ${visibleText(message)}`);
      }
    };
    const perform = async (
      title: string,
      work: (report: Step) => Promise<Outcome>,
    ): Promise<Outcome> => {
      try {
        step(title);
        return await work(step);
      } catch {
        return { ok: false, headline: "✗ Failed: unexpected error", facts: [] };
      } finally {
        if (isOpen(opened)) {
          showingProgress = false;
          ctx.ui.setStatus("peers-progress", undefined);
        }
      }
    };
    const progress =
      (configured: boolean): Progress =>
      async (action, title, work, kind = "setup") => {
        if (!dialog.active() || !isOpen(opened)) {
          return false;
        }
        if (busy() || reviewedRevision !== revision) {
          ctx.ui.notify(
            busy()
              ? BUSY
              : "Peers changed while this menu was open. Reopen it to review the current settings.",
            "warning",
          );
          return true;
        }

        const outcome = await track(async () => {
          testBackend?.observe?.consented(kind === "reset" ? "Disable" : action);
          if (kind === "setup") {
            setThemedStatus(ctx.ui, "peers", (theme) => footerLine("setting_up", theme));
          }
          const result = await perform(title, work);
          if (isOpen(opened)) {
            footer(ctx, result, kind, configured || result.ok || result.headline.startsWith("!"));
            pi.appendEntry?.("peers-report", result);
          }
          return result;
        });

        await showReport(dialog, "Result", outcomeLines(outcome), "Close");
        return true;
      };

    if (start === "reset") {
      const target = await whileLoading(ctx, resettable);
      if (target) {
        await reset(dialog, progress(false));
      } else if (dialog.active()) {
        ctx.ui.notify(NOTHING_TO_RESET, "info");
      }
      return;
    }

    const setup = await whileLoading(ctx, async () => checkSetup(ctx, agentDir));
    const run = progress(setup.configured);
    if (start === "setup") {
      await setup.open(dialog, run);
      return;
    }

    const target = await whileLoading(ctx, resettable);
    const viewDoctor = async (): Promise<false> => {
      const lines = await whileLoading(ctx, async () =>
        doctorReport(agentDir, { inMenu: true, liveLinks: liveLinks() }).then(doctorLines, () => [
          "✗ Doctor could not read the setup files.",
        ]),
      );
      await showReport(dialog, "Doctor", lines);
      return false;
    };
    const viewReset = async (): Promise<boolean> => {
      if (target) {
        return reset(dialog, run);
      }
      await showReport(dialog, "Reset", [NOTHING_TO_RESET]);
      return false;
    };
    const present = async (): Promise<void> => {
      const status = statusSummary(liveStatus(), diagnostic, { inMenu: true });
      const reconnectOption = busy() ? "Reconnect: Busy" : "Reconnect";
      const resetOption = target ? "Reset" : "Reset: Nothing to reset";
      const choices = [
        {
          label: `Status: ${STATE_VALUES[status.state]}`,
          open: async () => {
            await showReport(dialog, "Status", statusText(status).split("\n"));
            return false;
          },
        },
        {
          label: `Setup: ${busy() ? "Applying…" : setup.value}`,
          writes: true,
          open: async () => setup.open(dialog, run),
        },
        { label: "Doctor", open: viewDoctor },
        {
          label: setup.configured ? reconnectOption : "Reconnect: Not set up",
          writes: true,
          open: async () => setup.configured && reconnect(dialog, run),
        },
        { label: busy() ? "Reset: Busy" : resetOption, writes: true, open: viewReset },
      ];
      const choice = await dialog.select(
        "Peers",
        choices.map(({ label }) => label),
      );
      const selected = choices.find(({ label }) => label === choice);
      if (selected === undefined) {
        return;
      }
      if (selected.writes === true && busy()) {
        ctx.ui.notify(BUSY, "warning");
      } else if (await selected.open()) {
        return;
      }
      await present();
    };
    await present();
  };

  const menuCommand = async (
    action: "setup" | "reset" | undefined,
    ctx: PeersContext,
    notify: PeersContext["ui"]["notify"],
  ): Promise<void> => {
    if (!hasTerminalDialogs(ctx)) {
      notify(
        action === undefined ? statusText(summary()) : `/peers ${action} needs Pi's terminal UI.`,
        action === undefined ? "info" : "warning",
      );
      return;
    }

    try {
      if (action !== undefined && busy()) {
        notify(BUSY, "warning");
      } else {
        await openMenu(ctx, action);
      }
    } catch (error) {
      notify(
        refusalText(
          error instanceof Error ? error : undefined,
          "The peers menu could not open. Run /peers doctor to check your files.",
        ),
        "error",
      );
    }
  };

  pi.registerCommand("peers", {
    description: "Peers menu: status, setup, doctor, reconnect, reset",
    getArgumentCompletions: (prefix) => {
      const items = COMMANDS.flatMap(({ value, description }) =>
        value.startsWith(prefix) ? [{ value, label: value, description }] : [],
      );

      return items.length === 0 ? null : items;
    },
    handler: async (args, ctx) => {
      const started = generation;
      if (!isOpen(started)) {
        return;
      }
      const notify: PeersContext["ui"]["notify"] = (message, level) => {
        if (isOpen(started)) {
          ctx.ui.notify(message, level);
        }
      };
      const action = args.trim();

      if (action !== "" && !isOneOf(ACTIONS, action)) {
        notify(`Unknown /peers action. Usage: /peers [${ACTIONS.join("|")}]`, "warning");

        return;
      }

      if (action === "" || action === "setup" || action === "reset") {
        await menuCommand(action === "" ? undefined : action, ctx, notify);

        return;
      }

      if (action === "doctor") {
        notify(
          `${await doctor(getAgentDir(), { liveLinks: liveLinks() })}\nLive: ${summary().headline}`,
          "info",
        );

        return;
      }

      if (action === "reconnect") {
        if (busy()) {
          notify(BUSY, "warning");

          return;
        }

        const outcome = await track(async () => reconnectOutcome(ctx));
        notify(outcomeText(outcome), outcomeLevel(outcome));

        return;
      }

      const remote = await remoteStatus(getAgentDir()).catch(() => undefined);
      notify(
        remote === undefined ? statusText(summary()) : `${statusText(summary())}\n${remote}`,
        "info",
      );
    },
  });
}
