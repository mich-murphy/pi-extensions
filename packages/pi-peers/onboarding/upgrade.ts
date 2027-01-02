import type { Schema } from "effect";
import { loadConfiguration, visibleText } from "../adapter/config.ts";
import type { Configuration } from "../adapter/config.ts";
import { stableValue } from "../protocol/identity.ts";
import { activationForm, restartAndConnect } from "./activation.ts";
import { inspectSetup, readManaged, setupPaths } from "./backend.ts";
import { regularBytes } from "./files.ts";
import type { ManagedSetup } from "./managed.ts";
import { readPages } from "./menu/dialogs.ts";
import { gateText, review, reviewedAction, withTechnical } from "./menu/forms.ts";
import type { Flow } from "./menu/forms.ts";
import type { Outcome, Step } from "./menu/progress.ts";
import { editRemote, remoteDraft, remoteGate, remoteOptions } from "./menu/remote-form.ts";
import { manageForm } from "./menu/setup-form.ts";
import type { ManageFormOptions } from "./menu/setup-form.ts";
import {
  afterSave,
  attempt,
  failed,
  GATEWAY_CHANGED,
  INCOMPLETE_NEXT,
  REVIEW_AGAIN,
} from "./outcome.ts";
import { currentPlan, localPlan, localReview, savedChoices } from "./plan.ts";
import type { LocalChoices, LocalPlan } from "./plan.ts";
import { RefusalError, SETTINGS_CHANGED } from "./refusal.ts";
import {
  endpointText,
  grantInto,
  joinAddress,
  keptLink,
  linkedPlan,
  OTHER_COMPUTER,
  remoteReview,
  savedLink,
  savedTailscale,
  unlinkedPlan,
} from "./remote.ts";
import type { Endpoint, RemoteIntent } from "./remote.ts";
import type { ActivatePlan, GatewayControl, Reconnect, UpdateOffer } from "./route.ts";
import {
  findTailscale,
  listenAddress,
  resolveHost,
  TAILSCALE_PATHS,
  tailnetNameMismatch,
  tailscaleSelf,
  whoisName,
} from "./tailscale.ts";
import type { TailscaleSelf } from "./tailscale.ts";
import { saveOwnedPlan } from "./update.ts";

export type { ActivatePlan } from "./route.ts";

const RECONNECT_STEPS = ["Reconnecting this Pi"] as const;

const EDIT_STEPS = ["Saving the settings", "Connecting this Pi"] as const;

const LINK_STEP = "Checking Tailscale on this computer";

const RETIRED_NOTICE = "This link uses retired certificates or keys. Link again over Tailscale.";

const LINK_LABEL = "Link a remote computer";

type Manage = {
  readonly agentDir: string;
  readonly config: Configuration;
  readonly setup: ManagedSetup;
  readonly activate: ActivatePlan;
  readonly reconnect: Reconnect | undefined;
  readonly control: GatewayControl;
  readonly saved: LocalPlan | undefined;
  readonly tailscale: string | undefined;
  readonly upgrade: Flow | undefined;
  readonly update: UpdateOffer | undefined;
  shared: boolean;
};

type Link = { readonly endpoint: Endpoint; readonly retired: boolean } | undefined;

function linkOf(manage: Manage): Link {
  return manage.saved === undefined ? undefined : savedLink(manage.saved);
}

function retiredFiles(manage: Manage): string {
  return `Old certificate folders (pair-*) in ${visibleText(setupPaths(manage.agentDir).directory)} are no longer used and can be deleted. Setup never deletes them.`;
}

async function keepWork(reconnect: Reconnect | undefined, step: Step): Promise<Outcome> {
  step(RECONNECT_STEPS[0]);

  let source;
  try {
    source = await reconnect?.();
  } catch {
    return failed(
      "Reconnect failed",
      "the gateway did not accept this Pi",
      "Choose Setup › Activate saved configuration.",
    );
  }

  return {
    ok: true,
    headline:
      source === "saved"
        ? "✓ Connected with the saved settings"
        : "✓ Reconnected with this Pi’s current settings",
    facts: [],
    next: "Nothing was changed. Open another Pi session to collaborate.",
  };
}

function canonical(value: Schema.Json): string {
  return JSON.stringify(stableValue(value));
}

function rebuilder(manage: Manage): ((choices: LocalChoices) => LocalPlan) | undefined {
  const { config, saved } = manage;

  if (saved === undefined) {
    return undefined;
  }

  try {
    const rebuild = (choices: LocalChoices): LocalPlan =>
      keptLink(localPlan(choices, config.socketPath), saved);

    const again = rebuild(saved.choices);
    const normal = keptLink(saved, saved);

    return canonical(again.adapter) === canonical(normal.adapter) &&
      canonical(again.gateway) === canonical(normal.gateway)
      ? rebuild
      : undefined;
  } catch {
    return undefined;
  }
}

function changed(plan: LocalPlan): Array<[string, string]> {
  return [
    ["Machine", visibleText(plan.choices.machineId)],
    ["Scope", visibleText(plan.choices.scopeId)],
    ["Label", visibleText(plan.choices.label)],
    ["Permissions", plan.choices.permissions.join(", ") || "none"],
  ];
}

type Change = {
  readonly plan: LocalPlan;
  readonly failure: string;
  readonly labelOnly?: boolean;
  readonly done: Outcome;
};

async function changeWork(manage: Manage, change: Change, step: Step): Promise<Outcome> {
  const { agentDir, setup, activate } = manage;
  const { plan } = change;
  step(EDIT_STEPS[0]);
  const observed = await inspectSetup(agentDir, setup.socketPath);

  if (observed.sharedInstance !== manage.shared) {
    manage.shared = observed.sharedInstance;

    return failed(change.failure, GATEWAY_CHANGED, REVIEW_AGAIN);
  }

  const updated = await saveOwnedPlan(agentDir, setup, plan, true);
  try {
    step(EDIT_STEPS[1]);
    const restart = await restartAndConnect(
      { agentDir, setup: updated, control: manage.control, labelOnly: change.labelOnly === true },
      async (adapter) => activate({ ...plan, adapter }, updated, true),
    );

    const done = {
      ...change.done,
      technical: [
        ...(restart.notice === undefined ? [restart.detail] : []),
        "This Pi runtime explicitly replaced while idle.",
      ],
    };
    return restart.notice === undefined ? done : { ...done, notice: restart.notice };
  } catch (error) {
    return afterSave(error instanceof Error ? error : undefined, ["Settings saved."]);
  }
}

async function freshPlan(manage: Manage): Promise<LocalPlan> {
  const config = await loadConfiguration(manage.agentDir);
  const bytes = await regularBytes(setupPaths(manage.agentDir).gateway);

  if (config === undefined || bytes === undefined) {
    throw SETTINGS_CHANGED();
  }

  return currentPlan(config, bytes);
}

const CHANGE_LINES = [
  "This Pi reconnects with a fresh identity, so its inbox is lost. Other open sessions keep their old settings until they restart.",
  "A running gateway is asked to restart once only if its machine name matches the saved name. Nothing is resent.",
];

const CHANGE_TECHNICAL =
  "Owned config/metadata rechecked against their saved hashes under the setup lock, then replaced; no previous copy is kept. No blanket /reload, process/PID killing or uncertain-send replay.";

async function otherAddress(command: string, self: TailscaleSelf, host: string): Promise<string> {
  const address = await resolveHost(command, host);

  if (self.addresses.includes(address)) {
    throw new RefusalError(
      "that address is this computer",
      "Enter the other computer's MagicDNS name or tailnet IP",
    );
  }

  return address;
}

type LinkTarget = { readonly endpoint: Endpoint; readonly other: string | undefined };

async function linkEndpoint(
  command: string,
  self: TailscaleSelf,
  intent: RemoteIntent,
): Promise<LinkTarget> {
  if (intent.mode === "listen") {
    const endpoint: Endpoint = {
      mode: "listen",
      address: joinAddress(listenAddress(self), intent.port),
    };

    return intent.host === ""
      ? { endpoint, other: undefined }
      : {
          endpoint,
          other: await whoisName(command, await otherAddress(command, self, intent.host)),
        };
  }

  const address = await otherAddress(command, self, intent.host);

  return {
    endpoint: { mode: "connect", address: joinAddress(address, intent.port) },
    other: await whoisName(command, address),
  };
}

function grantNext(other: string | undefined): string {
  return other === undefined
    ? `Add the grant to your tailnet policy, replacing ${OTHER_COMPUTER} with the first label of the other computer's MagicDNS name.`
    : `Add the grant to your tailnet policy so ${visibleText(other)} may use sessions here.`;
}

async function linkWork(manage: Manage, intent: RemoteIntent, step: Step): Promise<Outcome> {
  step(LINK_STEP);
  const configured = manage.tailscale ?? savedTailscale(manage.saved);
  const command = await findTailscale(configured === undefined ? TAILSCALE_PATHS : [configured]);
  const self = await tailscaleSelf(command);
  if (self.name !== manage.config.machineId) {
    throw tailnetNameMismatch(self.name, manage.config.machineId);
  }
  const { endpoint, other } = await linkEndpoint(command, self, intent);
  const plan = linkedPlan(await freshPlan(manage), endpoint, configured);

  const grant = grantInto(
    self.name,
    other ?? OTHER_COMPUTER,
    plan.choices.scopeId,
    intent.mode === "listen" ? intent.port : undefined,
  );

  return changeWork(
    manage,
    {
      plan,
      failure: "Linking failed",
      done: {
        ok: true,
        headline: `✓ Linked over Tailscale — ${endpointText(endpoint)}`,
        facts: [
          ["This computer", visibleText(self.name)],
          ["Endpoint", endpointText(endpoint)],
        ],
        grant: JSON.stringify(grant),
        next: `${grantNext(other)} Then link the other computer the same way and choose Doctor (see docs/remote-setup.md).`,
      },
    },
    step,
  );
}

const LINK_NOTE = `Link this computer with one other computer over Tailscale. One computer listens on its tailnet IP and the other connects to it. Nothing changes until you choose Link.`;

function linkForm(manage: Manage): Flow {
  return async (dialog, run) => {
    const link = linkOf(manage);
    const draft = remoteDraft(link?.retired === false ? link.endpoint : undefined);

    const present = async (): Promise<boolean> => {
      const state = remoteGate(draft);
      const action = `Link: ${gateText(state)}`;
      const answer = await dialog.select(`Link\n${LINK_NOTE}`, [
        ...remoteOptions(draft),
        action,
        "Back",
      ]);
      if (answer === undefined || answer === "Back") {
        return false;
      }
      if (answer === action) {
        const details = withTechnical(
          [
            ...(state.kind === "ready" ? remoteReview(state.value, manage.config.machineId) : []),
            ...CHANGE_LINES,
            ...(link?.retired === true ? [retiredFiles(manage)] : []),
          ],
          [CHANGE_TECHNICAL],
        );
        const blocked =
          state.kind === "ready" ? undefined : `Link is not ready: ${gateText(state)}`;
        if ((await review(dialog, "Link", details, blocked)) && state.kind === "ready") {
          return run("Link", "Linking", async (step) =>
            attempt("Linking failed", INCOMPLETE_NEXT, async () =>
              linkWork(manage, state.value, step),
            ),
          );
        }
      } else {
        await editRemote(dialog, draft, answer);
      }
      return present();
    };
    return present();
  };
}

async function unlinkWork(manage: Manage, endpoint: Endpoint, step: Step): Promise<Outcome> {
  return changeWork(
    manage,
    {
      plan: unlinkedPlan(await freshPlan(manage)),
      failure: "Removing the link failed",
      done: {
        ok: true,
        headline: "✓ Remote link removed",
        facts: [["Was", endpointText(endpoint)]],
        next: "This computer no longer listens or connects. Remove the link on the other computer, and its grants from your tailnet policy.",
      },
    },
    step,
  );
}

function unlinkForm(manage: Manage, endpoint: Endpoint): Flow {
  return reviewedAction(
    "Remove link",
    "Removing the link",
    withTechnical(
      [
        `Stop ${endpointText(endpoint)}.`,
        "Removes the remote link. Local sessions keep working. Your tailnet policy is not changed.",
        ...CHANGE_LINES,
      ],
      [CHANGE_TECHNICAL],
    ),
    async (step) =>
      attempt("Removing the link failed", INCOMPLETE_NEXT, async () =>
        unlinkWork(manage, endpoint, step),
      ),
  );
}

function editDetails(manage: Manage, plan: LocalPlan | undefined): Array<string> {
  const link = linkOf(manage);

  return withTechnical(
    [
      "Applies to every project on this account. Peer messages may wake the model, which costs provider usage.",
      manage.shared
        ? "Apply saves the changes. It restarts a running gateway once only if the machine name is unchanged and verified. Otherwise close all Pi sessions using the socket and reopen Pi."
        : "Apply saves the changes and connects this Pi with them. Other sessions keep the old settings until they restart.",
      "This Pi reconnects with a fresh identity, so its inbox is lost. The gateway install is kept.",
      ...(link === undefined
        ? []
        : [
            "The remote link is kept. Your tailnet policy, not these permissions, decides what other computers may do here.",
          ]),
    ],
    [
      ...(plan === undefined ? [] : [localReview(plan, link !== undefined)]),
      `Owned config/metadata rechecked against their saved hashes under the setup lock, then replaced; no previous copy is kept. Socket ${visibleText(manage.config.socketPath)} unchanged. A single machine-bound restart may be sent; it is never replayed. This Pi runtime is replaced only while idle, with a new nonce. No send replay.`,
    ],
  );
}

function managementActions(manage: Manage): ManageFormOptions["actions"] {
  const { setup, reconnect, update } = manage;
  const link = linkOf(manage);
  return [
    ...(update === undefined ? [] : [{ label: "Update gateway", open: update.open }]),
    {
      label: "Keep and reconnect",
      open: reviewedAction(
        "Reconnect",
        "Reconnecting",
        [
          "Reuse this Pi’s current settings, or load the saved settings if this Pi has no runtime. Nothing is written.",
        ],
        async (step) => keepWork(reconnect, step),
        { kind: "reconnect" },
      ),
    },
    {
      label: "Activate saved configuration",
      open: activationForm({
        agentDir: manage.agentDir,
        setup,
        reconnect,
        control: manage.control,
      }),
    },
    {
      label: LINK_LABEL,
      open: manage.upgrade ?? linkForm(manage),
    },
    ...(link === undefined
      ? []
      : [{ label: "Remove the remote link", open: unlinkForm(manage, link.endpoint) }]),
  ];
}

async function savedPlan(agentDir: string, config: Configuration): Promise<LocalPlan | undefined> {
  try {
    const bytes = await regularBytes(setupPaths(agentDir).gateway);

    return bytes === undefined ? undefined : currentPlan(config, bytes);
  } catch {
    return undefined;
  }
}

export async function manageRoute(
  agentDir: string,
  activate: ActivatePlan,
  reconnect: Reconnect | undefined,
  control: GatewayControl,
  upgrade?: Flow,
  tailscale?: string,
  update?: UpdateOffer,
): Promise<Flow | undefined> {
  const config = await loadConfiguration(agentDir);

  if (config === undefined) {
    return undefined;
  }

  const setup = await readManaged(agentDir, config);

  if (setup === undefined) {
    return undefined;
  }

  const observed = await inspectSetup(agentDir, setup.socketPath);

  const manage: Manage = {
    agentDir,
    config,
    setup,
    activate,
    reconnect,
    control,
    saved: await savedPlan(agentDir, config),
    tailscale,
    upgrade,
    update,
    shared: observed.sharedInstance,
  };

  const rebuild = rebuilder(manage);

  const screen = manageScreen(manage, rebuild);
  if (linkOf(manage)?.retired !== true) {
    return screen;
  }
  return async (dialog, run) =>
    (await readPages(dialog, "Retired link", [RETIRED_NOTICE, retiredFiles(manage)], "Continue")) &&
    screen(dialog, run);
}

function labelOnlyEdit(saved: LocalPlan | undefined, plan: LocalPlan): boolean {
  return (
    saved !== undefined &&
    saved.adapter.label !== plan.adapter.label &&
    canonical({ ...saved.adapter, label: plan.adapter.label }) === canonical(plan.adapter) &&
    canonical(saved.gateway) === canonical(plan.gateway)
  );
}

function manageScreen(manage: Manage, rebuild: ManageFormOptions["rebuild"]): Flow {
  const link = linkOf(manage);

  const saved = savedChoices(manage.config);
  return manageForm({
    saved,
    details: (plan) => editDetails(manage, plan),
    apply: async (plan, step) =>
      attempt("Changing settings failed", INCOMPLETE_NEXT, async () =>
        changeWork(
          manage,
          {
            plan,
            failure: "Changing settings failed",
            labelOnly: labelOnlyEdit(manage.saved, plan),
            done: {
              ok: true,
              headline: `✓ Settings changed — connected as ${visibleText(plan.adapter.machineId)}`,
              facts: changed(plan),
              next: "Other open Pi sessions keep the old settings until they restart.",
            },
          },
          step,
        ),
      ),
    actions: managementActions(manage),
    ...(link === undefined
      ? null
      : {
          fixedIdentity: [
            `Set up as ${visibleText(manage.config.machineId)}, linked over Tailscale (${endpointText(link.endpoint)}).`,
            "The machine name must match this computer's tailnet name.",
            `Scope: ${visibleText(saved.scopeId)}. Can't change here: your tailnet policy grants name this scope.`,
            "Remove the remote link to change either setting.",
          ].join("\n"),
        }),
    ...(rebuild === undefined ? null : { rebuild }),
  });
}
