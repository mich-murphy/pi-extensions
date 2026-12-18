import type { Configuration } from "../adapter/config.js";
import type { SetupBackend } from "./backend.js";
import type { ManagedSetup } from "./managed.js";
import type { Progress } from "./menu/forms.js";
import type { Screen } from "./menu/model.js";
import type { LocalPlan } from "./plan.js";

export type ActivatePlan = (
  plan: LocalPlan,
  setup: ManagedSetup,
  replace?: boolean,
) => Promise<void>;

export type ReviewedAdapter = { readonly config: Configuration; readonly setup: ManagedSetup };

export type Reconnect = (
  fresh?: boolean,
  reviewed?: ReviewedAdapter,
) => Promise<void> | Promise<"current" | "saved" | undefined>;

export type LiveGateway = {
  readonly machineId: string;
  readonly gatewaySha256: string | undefined;
  readonly stillOpen?: () => boolean;
};

export type RunningGateway = (socketPath: string) => LiveGateway | undefined;

export type Restart = (
  setup: ManagedSetup,
  signal: AbortSignal,
) => Promise<"acknowledged" | "uncertain">;

export type GatewayControl = {
  readonly running: RunningGateway | undefined;
  readonly restart: Restart;
};

export type ReviewedRestart = {
  readonly setup: ManagedSetup;
  readonly agentDir: string;
  readonly control: GatewayControl;
  readonly activation?: boolean;
  readonly labelOnly?: boolean;
};

export type ActivationOptions = {
  readonly agentDir: string;
  readonly setup: ManagedSetup;
  readonly reconnect: Reconnect | undefined;
  readonly control: GatewayControl;
};

export type UpdateOffer = {
  readonly installed: string;
  readonly pinned: string;
  readonly screen: (progress: Progress) => Screen;
};

export type Acquisition = {
  readonly backend?: SetupBackend;
  readonly description: string;
  readonly blocked?: string;
};

export type SetupRoute = {
  readonly value: string;
  readonly description: string;
  readonly configured: boolean;
  readonly screen?: (progress: Progress) => Screen;
  readonly cancelled: () => Notice;
};

export type Notice = { readonly message: string; readonly level: "info" | "warning" };

export const NO_CHANGES: Notice = { message: "Cancelled. Nothing was changed.", level: "info" };

export const SETUP_STEPS = [
  "Getting the verified gateway",
  "Saving private configuration",
  "Starting the gateway and connecting",
] as const;

export const NOTHING_TO_RESET = "Nothing to reset: peers is not set up.";
