import type { Configuration } from "../adapter/config.js";
import { withReviewedSetup } from "./backend.js";
import { digest, withRegularFile } from "./files.js";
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
import { SETTINGS_CHANGED } from "./refusal.js";
import type { ActivationOptions, ReviewedRestart } from "./route.js";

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

const LOST_ACK =
  "Connected to the saved settings; restart acknowledgement was lost. No second request was sent.";
const UNCONFIRMED =
  "The gateway did not confirm the restart. No second request was sent. Check Status or choose Reconnect before trying again.";
export const LIVE_VERSION_UNKNOWN = "The running gateway version could not be verified.";

type RestartResult = "not-running" | "already-live" | "acknowledged" | "uncertain" | "unknown";

async function dispatch(
  { setup, control }: ReviewedRestart,
  lock: AbortSignal,
): Promise<RestartResult> {
  const result = await withRegularFile(setup.gatewayPath, async (bytes, fd) => {
    if (digest(bytes) !== setup.gatewaySha256) {
      throw SETTINGS_CHANGED();
    }

    lock.throwIfAborted();

    return control.restart(setup, { fd, signal: lock });
  });
  if (result === undefined) {
    throw SETTINGS_CHANGED();
  }

  return result;
}

async function restartIfKnown(
  reviewed: ReviewedRestart,
  machineId: string,
  lock: AbortSignal,
): Promise<RestartResult> {
  const { setup, control, activation } = reviewed;
  if (await socketAbsent(setup.socketPath)) {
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

  return activation === true && live.gatewaySha256 === setup.gatewaySha256
    ? "already-live"
    : dispatch(reviewed, lock);
}

function checkRebound({ control, setup }: ReviewedRestart, machineId: string): void {
  const live = control.running?.(setup.socketPath);
  if (live !== undefined && live.machineId !== machineId) {
    throw gatewayPending(machineId, live.machineId, true);
  }
}

async function connectAfterRestart(
  reviewed: ReviewedRestart,
  config: Configuration,
  restarted: RestartResult,
  connect: (config: Configuration) => Promise<void>,
): Promise<void> {
  if (restarted === "uncertain") {
    checkRebound(reviewed, config.machineId);
  }

  try {
    await connect(config);
  } catch (error) {
    if (restarted === "unknown") {
      throw gatewayPending(config.machineId);
    }
    if (restarted === "uncertain") {
      checkRebound(reviewed, config.machineId);
      throw new NotActiveError(UNCONFIRMED);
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

  await connectAfterRestart(reviewed, config, restarted, connect);
  if (restarted === "uncertain") {
    return { detail: LOST_ACK, notice: LOST_ACK };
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
