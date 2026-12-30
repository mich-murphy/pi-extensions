import type { Configuration } from "../adapter/config.js";
import { withReviewedSetup } from "./backend.js";
import { digest, regularBytes } from "./files.js";
import { socketAbsent } from "./managed.js";
import { actionForm, withTechnical } from "./menu/forms.js";
import type { Progress } from "./menu/forms.js";
import type { Screen } from "./menu/model.js";
import type { Outcome, Step } from "./menu/progress.js";
import {
  activationIds,
  attempt,
  NotActiveError,
  pendingOutcome,
  WAIT_FOR_GATEWAY,
} from "./outcome.js";
import { RefusalError, SETTINGS_CHANGED } from "./refusal.js";
import type { ActivationOptions, LiveGateway, ReviewedRestart } from "./route.js";

const STEPS = [
  "Checking whether to restart the gateway",
  "Connecting to the saved configuration",
] as const;

function gatewayPending(saved: string, running?: string, attempted = false): NotActiveError {
  const restart = attempted
    ? "The running gateway did not confirm the request. No second request was sent."
    : "No restart was sent.";

  return new NotActiveError(`${activationIds(saved, running)}. ${restart} ${WAIT_FOR_GATEWAY}`);
}

const RESTART_UNCONFIRMED =
  "Connected to the saved settings; the restart was not confirmed. No second request was sent.";
export const LIVE_VERSION_UNKNOWN = "The running gateway version could not be verified.";

type RestartResult = "not-running" | "already-live" | "acknowledged" | "uncertain" | "unknown";

async function dispatch(
  { setup, control }: ReviewedRestart,
  live: LiveGateway,
  lock: AbortSignal,
): Promise<RestartResult> {
  const gateway = await regularBytes(setup.gatewayPath);
  if (gateway === undefined || digest(gateway) !== setup.gatewaySha256) {
    throw SETTINGS_CHANGED();
  }

  if (
    live.stillOpen?.() === false ||
    control.running?.(setup.socketPath)?.machineId !== live.machineId
  ) {
    throw gatewayPending(live.machineId);
  }

  lock.throwIfAborted();

  return control.restart(setup, lock);
}

async function restartIfKnown(
  reviewed: ReviewedRestart,
  machineId: string,
  lock: AbortSignal,
): Promise<RestartResult> {
  const { setup, control, activation } = reviewed;
  const absent = await socketAbsent(setup.socketPath);
  lock.throwIfAborted();

  if (absent) {
    return "not-running";
  }

  const live = control.running?.(setup.socketPath);
  if (live === undefined) {
    if (activation === true) {
      return "unknown";
    }

    throw gatewayPending(machineId);
  }

  if (live.machineId !== machineId) {
    throw gatewayPending(machineId, live.machineId);
  }

  return (activation === true || reviewed.labelOnly === true) &&
    live.gatewaySha256 === setup.gatewaySha256
    ? "already-live"
    : dispatch(reviewed, live, lock);
}

async function connectAfterRestart(
  config: Configuration,
  restarted: RestartResult,
  connect: (config: Configuration) => Promise<void>,
): Promise<void> {
  try {
    await connect(config);
  } catch (error) {
    if (error instanceof RefusalError) {
      throw error;
    }
    if (restarted === "unknown") {
      throw gatewayPending(config.machineId);
    }
    if (restarted === "uncertain") {
      throw gatewayPending(config.machineId, undefined, true);
    }

    throw error;
  }
}

export async function restartAndConnect(
  reviewed: ReviewedRestart,
  connect: (config: Configuration) => Promise<void>,
): Promise<{ detail: string; notice?: string }> {
  const { agentDir, setup } = reviewed;
  const { config, restarted } = await withReviewedSetup(agentDir, setup, async (saved, lock) => ({
    config: saved,
    restarted: await restartIfKnown(reviewed, saved.machineId, lock),
  }));

  await connectAfterRestart(config, restarted, connect);
  if (restarted === "uncertain") {
    return { detail: RESTART_UNCONFIRMED, notice: RESTART_UNCONFIRMED };
  }

  return {
    detail:
      restarted === "acknowledged"
        ? "One machine-bound restart was acknowledged."
        : "No restart was sent.",
  };
}

async function activateSaved(
  { agentDir, setup, reconnect, control }: ActivationOptions,
  step: Step,
): Promise<Outcome> {
  try {
    step(STEPS[0]);
    const restart = await restartAndConnect(
      { agentDir, setup, control, activation: true },
      async (config) => {
        step(STEPS[1]);
        if (reconnect === undefined) {
          throw new NotActiveError(
            "This Pi cannot reconnect. Open a new Pi session to use the saved settings.",
          );
        }

        await reconnect(true, { config, setup });
      },
    );

    return {
      ok: true,
      headline: "✓ Saved configuration activated",
      facts: [],
      next: `${restart.notice ?? "This Pi is connected."} ${LIVE_VERSION_UNKNOWN}`,
      technical: [
        restart.detail,
        "Guarded local registration succeeded; no application requests were replayed.",
      ],
    };
  } catch (error) {
    if (error instanceof NotActiveError) {
      return pendingOutcome("Settings saved", error.message);
    }

    throw error;
  }
}

export function activationScreen(activation: ActivationOptions, progress: Progress): Screen {
  return actionForm({
    title: "Activate",
    note: "Connects this Pi with the saved settings. If a gateway with the same machine name needs to load them, it is asked to restart once.",
    details: () =>
      withTechnical(
        [
          "If this Pi needs a new identity to use the saved settings, it keeps its current inbox until the new connection succeeds.",
          "Setup sends no request if the running machine name is different or unknown. A gateway with a different name refuses the request if it rebinds during setup.",
        ],
        [
          `Saved configuration ${activation.setup.gatewayPath}, expected SHA256 ${activation.setup.gatewaySha256}. Guarded admission never uses a different generation. Keys and settings are unchanged; nothing is resent.`,
        ],
      ),
    detailsDescription: "What activating changes and keeps.",
    consent: () => ({
      label: "Connect and activate",
      action: "Activate",
      gate: { kind: "ready", value: undefined },
      description:
        "Connect this Pi with the saved settings, restarting only if it can verify the same machine name and the saved generation is not live.",
      run: () => {
        progress("Activating", STEPS, async (step) =>
          attempt("Activation failed", "Your settings are saved.", async () =>
            activateSaved(activation, step),
          ),
        );
      },
    }),
  });
}
