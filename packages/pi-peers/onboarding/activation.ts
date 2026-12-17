import { withReviewedSetup } from "./backend.js";
import type { ManagedSetup } from "./managed.js";
import { actionForm, withTechnical } from "./menu/forms.js";
import type { Progress } from "./menu/forms.js";
import type { Screen } from "./menu/model.js";
import type { Outcome } from "./menu/progress.js";
import { activationIds, attempt, failed, WAIT_FOR_GATEWAY } from "./outcome.js";
import type { Reconnect } from "./route.js";

const STEP = "Connecting to the saved configuration";

async function activateSaved({
  agentDir,
  setup,
  reconnect,
  runningMachineId,
}: Parameters<typeof activationScreen>[0]): Promise<Outcome> {
  return withReviewedSetup(agentDir, setup, async (config) => {
    try {
      if (reconnect === undefined) {
        throw new Error("This Pi cannot reconnect");
      }

      await reconnect(true);
    } catch {
      return failed(
        "Activation pending",
        activationIds(config.machineId, runningMachineId),
        `No restart was sent. ${WAIT_FOR_GATEWAY}`,
      );
    }

    return {
      ok: true,
      headline: "✓ Saved configuration activated",
      facts: [],
      next: "This Pi is connected. Choose Doctor to check the remote link.",
      technical: [
        "Guarded local registration succeeded. No restart or application requests were sent.",
      ],
    };
  });
}

export function activationScreen(
  activation: {
    readonly agentDir: string;
    readonly setup: ManagedSetup;
    readonly reconnect: Reconnect | undefined;
    readonly runningMachineId: string | undefined;
  },
  progress: Progress,
): Screen {
  return actionForm({
    title: "Activate",
    note: "Connects this Pi with the saved settings. It never stops a running gateway.",
    details: () =>
      withTechnical(
        [
          "If the machine name changed, this Pi connects with a new identity and loses its inbox only after it connects.",
          "If the old gateway is still running, close its Pi sessions before trying again.",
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
      description: "Connect this Pi with the saved settings without restarting the gateway.",
      run: () => {
        progress("Activating", [STEP], async (step) => {
          step(STEP);
          return attempt("Activation failed", "Your settings are saved.", async () =>
            activateSaved(activation),
          );
        });
      },
    }),
  });
}
