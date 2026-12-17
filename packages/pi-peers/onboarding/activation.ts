import { withReviewedSetup } from "./backend.js";
import { gatewayStopped } from "./managed.js";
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
import type { ActivationOptions, ReviewedRestart } from "./route.js";

const STEPS = [
  "Checking whether to restart the gateway",
  "Connecting to the saved configuration",
] as const;

function gatewayPending(saved: string, running?: string): NotActiveError {
  return new NotActiveError(
    `${activationIds(saved, running)}. No restart was sent. ${WAIT_FOR_GATEWAY}`,
  );
}

type RestartResult = "not-running" | "already-live" | "acknowledged" | "uncertain" | "unknown";

async function restartIfKnown({
  setup,
  machineId,
  control,
  activation,
  restartExecutable,
}: ReviewedRestart): Promise<RestartResult> {
  if (await gatewayStopped(setup.socketPath)) {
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
    : control.restart(setup, restartExecutable);
}

export async function restartAndConnect(
  reviewed: ReviewedRestart,
  connect: () => Promise<void>,
): Promise<string> {
  const restarted = await restartIfKnown(reviewed);

  try {
    await connect();
  } catch (error) {
    if (restarted === "unknown") {
      throw gatewayPending(reviewed.machineId);
    }

    if (restarted !== "uncertain") {
      throw error;
    }
  }

  if (restarted === "uncertain") {
    throw new NotActiveError(
      "The gateway did not confirm the restart. No second request was sent. Check Status or choose Reconnect before trying again.",
    );
  }

  return restarted === "acknowledged"
    ? "One machine-bound restart was acknowledged."
    : "No restart was sent.";
}

async function activateSaved(
  { agentDir, setup, reconnect, control }: ActivationOptions,
  step: Step,
): Promise<Outcome> {
  return withReviewedSetup(agentDir, setup, async (config) => {
    try {
      step(STEPS[0]);
      const restart = await restartAndConnect(
        { setup, machineId: config.machineId, control, activation: true },
        async () => {
          step(STEPS[1]);
          if (reconnect === undefined) {
            throw new NotActiveError(
              "This Pi cannot reconnect. Open a new Pi session to use the saved settings.",
            );
          }

          await reconnect(true);
        },
      );

      return {
        ok: true,
        headline: "✓ Saved configuration activated",
        facts: [],
        next: "This Pi is connected. Choose Doctor to check the remote link.",
        technical: [
          restart,
          "Guarded local registration succeeded; no application requests were replayed.",
        ],
      };
    } catch (error) {
      if (error instanceof NotActiveError) {
        return pendingOutcome("Settings saved", error.message);
      }

      throw error;
    }
  });
}

export function activationScreen(activation: ActivationOptions, progress: Progress): Screen {
  return actionForm({
    title: "Activate",
    note: "Connects this Pi with the saved settings. If a gateway with the same machine name needs to load them, it is asked to restart once.",
    details: () =>
      withTechnical(
        [
          "If the machine name changed, this Pi connects with a new identity and loses its inbox only after it connects.",
          "Setup never restarts a gateway with a different or unknown machine name. Close its Pi sessions before trying again.",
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
