import { randomBytes } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { decodeConfiguration } from "../adapter/config.js";
import { LIVE_VERSION_UNKNOWN, restartAndConnect } from "./activation.js";
import {
  changedSetupFiles,
  executableDigest,
  hasUnfinishedFiles,
  inspectSetup,
  setupPaths,
} from "./backend.js";
import type { SetupBackend } from "./backend.js";
import {
  GATEWAY_LOCAL_SETUP_CAPABILITIES,
  GATEWAY_REMOTE_SETUP_CAPABILITIES,
  olderGatewayVersion,
} from "./catalog.js";
import { createPrivate, digest, durableUnlink, regularBytes, withSetupLock } from "./files.js";
import { gatewayVersion, validateExecutable } from "./managed.js";
import { actionForm, BLOCKED_HELP, withTechnical } from "./menu/forms.js";
import type { Progress } from "./menu/forms.js";
import type { Screen } from "./menu/model.js";
import type { Outcome, Step } from "./menu/progress.js";
import {
  failedWith,
  INCOMPLETE_NEXT,
  NotActiveError,
  pendingOutcome,
  refusalText,
  SAVED_NEXT,
} from "./outcome.js";
import { replaceOwned } from "./owned-file.js";
import { RefusalError, SETTINGS_CHANGED } from "./refusal.js";
import type { Acquisition, GatewayControl, Reconnect, UpdateOffer } from "./route.js";
import {
  cachedSchema,
  managedSchema,
  decodeCached,
  decodeManaged,
  decodeGateway,
  isRetiredRemote,
  parseJson,
} from "./schema.js";
import { savedEditComplete } from "./update.js";

const decodeRepair = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    beforeMetadataSha256: managedSchema.fields.adapterSha256,
    beforeInstalledSha256: managedSchema.fields.adapterSha256,
    nextManaged: managedSchema,
    nextInstalled: cachedSchema,
  }),
  { onExcessProperty: "error" },
);

type Ledger = ReturnType<typeof decodeRepair>;

const json = (value: Schema.Json): string => `${JSON.stringify(value, null, 2)}\n`;

async function inspectOwned(agentDir: string, requireRemote = false, editFinished = false) {
  const paths = setupPaths(agentDir);
  const metadata = await regularBytes(paths.metadata);

  if (metadata === undefined) {
    return undefined;
  }

  await ownedDirectory(paths.directory);

  const [installed, adapter, gateway, pairing, pending, prepared, reset, repair] =
    await Promise.all(
      [
        paths.installed,
        paths.adapter,
        paths.gateway,
        join(paths.directory, "pairing.json"),
        paths.journal,
        paths.prepared,
        join(paths.directory, "reset.json"),
        join(paths.directory, "repair.json"),
      ].map(async (path) => regularBytes(path)),
    );

  if ((pending !== undefined && !editFinished) || prepared !== undefined || reset !== undefined) {
    throw new RefusalError(
      "a previous setup or reset did not finish",
      "Choose Reset in /peers, then Setup again",
    );
  }

  if (installed === undefined || adapter === undefined || gateway === undefined) {
    throw new RefusalError(
      "setup files are missing or were edited by hand",
      "Choose Reset in /peers, then Setup again",
    );
  }

  const record = decodeManaged(parseJson(metadata));
  const cache = decodeCached(parseJson(installed));
  verifyProjections(paths, record, { adapter, gateway, pairing });
  const ledger = repair === undefined ? undefined : decodeRepair(parseJson(repair));

  if (ledger === undefined) {
    if (cache.executable !== record.executable || cache.sha256 !== record.executableSha256) {
      throw new Error("The setup records disagree about the gateway program; files were kept");
    }
  } else {
    validateLedger(ledger, record, metadata, installed);
  }

  return {
    paths,
    metadata,
    installed,
    record,
    ledger,
    remote: requireRemote || linked(decodeGateway(parseJson(gateway)).remote),
  };
}

function linked(remote: ReturnType<typeof decodeGateway>["remote"]): boolean {
  return remote !== undefined && !isRetiredRemote(remote);
}

async function ownedDirectory(path: string): Promise<void> {
  const directory = await lstat(path);

  if (
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    (directory.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  ) {
    throw new Error("The pi-peers folder is not private to you, so repair stopped");
  }
}

function verifyProjections(
  paths: ReturnType<typeof setupPaths>,
  record: ReturnType<typeof decodeManaged>,
  files: { adapter: Buffer; gateway: Buffer; pairing: Buffer | undefined },
): void {
  const config = decodeConfiguration(parseJson(files.adapter));

  if (
    record.gatewayPath !== paths.gateway ||
    record.socketPath !== config.socketPath ||
    changedSetupFiles(paths, record, files).length > 0
  ) {
    throw new Error("The setup files were edited by hand, so repair stopped");
  }
}

type Owned = NonNullable<Awaited<ReturnType<typeof inspectOwned>>>;

function validateLedger(
  ledger: Ledger,
  record: Owned["record"],
  metadata: Buffer,
  installed: Buffer,
): void {
  const same = [
    "version",
    "adapterSha256",
    "gatewaySha256",
    "pairingSha256",
    "gatewayPath",
    "socketPath",
  ] as const;

  if (
    !same.every((key) => ledger.nextManaged[key] === record[key]) ||
    ledger.nextManaged.executable !== ledger.nextInstalled.executable ||
    ledger.nextManaged.executableSha256 !== ledger.nextInstalled.sha256 ||
    ![ledger.beforeMetadataSha256, digest(json(ledger.nextManaged))].includes(digest(metadata)) ||
    ![ledger.beforeInstalledSha256, digest(json(ledger.nextInstalled))].includes(digest(installed))
  ) {
    throw new Error("The saved repair record is invalid; files were kept");
  }
}

async function healthy(owned: Owned): Promise<boolean> {
  try {
    if ((await executableDigest(owned.record.executable)) !== owned.record.executableSha256) {
      return false;
    }

    await validateExecutable(
      owned.record.executable,
      owned.remote ? GATEWAY_REMOTE_SETUP_CAPABILITIES : GATEWAY_LOCAL_SETUP_CAPABILITIES,
    );

    return true;
  } catch {
    return false;
  }
}

export type SetupCondition =
  | { readonly kind: "interrupted" | "repair" }
  | { readonly kind: "blocked"; readonly reason: string };

function blockedReason(error: unknown): string {
  if (error instanceof RefusalError) {
    return `${error.reason}. ${error.fix}`;
  }

  const [first = ""] = error instanceof Error ? error.message.split("\n") : [];

  return first === "" ? "its saved files are unreadable" : first.slice(0, 160);
}

export async function setupCondition(agentDir: string): Promise<SetupCondition | undefined> {
  try {
    const state = await inspectSetup(agentDir);

    const editFinished = state.pending && (await savedEditComplete(state.paths)) !== undefined;

    if (state.pending && !editFinished) {
      return { kind: "interrupted" };
    }

    if (!state.existing && !state.pending) {
      return (await hasUnfinishedFiles(agentDir)) ? { kind: "interrupted" } : undefined;
    }

    const owned = await inspectOwned(agentDir, false, editFinished);

    return owned === undefined || (owned.ledger === undefined && (await healthy(owned)))
      ? undefined
      : { kind: "repair" };
  } catch (error) {
    return { kind: "blocked", reason: blockedReason(error) };
  }
}

const STEPS = [
  "Getting the verified gateway",
  "Updating the install record",
  "Reconnecting this Pi",
] as const;

const REPAIR_TECHNICAL = (owned: Owned): string =>
  `Missing, tampered or unsafe old file ${owned.record.executable} is NEVER executed. Only a hash-verified prior helper may receive a bounded read-only --version --json probe to check mandatory capabilities; repair never uses it for gateway, lock, key or control operations and never deletes it itself. Only ${owned.paths.metadata} and ${owned.paths.installed} change, under a verified NEW helper's native lock. Create-only repair-install-* acquisition staging and the repair.json resumable ledger may remain after interruption; no previous copy of the metadata is kept; once the record is committed, the next gateway start removes superseded install folders older than an hour. Recheck unchanged configuration hashes before any metadata mutation. No configuration or key rewrite, automatic version policy, runtime replacement or uncertain-send replay. Reconnect is bounded and control-free; an already-running older gateway may reject guarded registration until it exits.`;

async function repairWork(
  agentDir: string,
  owned: Owned,
  backend: SetupBackend,
  reconnect: Reconnect | undefined,
  step: Step,
): Promise<Outcome> {
  step(STEPS[0]);

  try {
    await applyRepair(agentDir, owned, backend, (message) => {
      step(message.startsWith("Acquiring") ? STEPS[0] : STEPS[1]);
    });
  } catch (error) {
    return failedWith("Repair failed", error instanceof Error ? error : undefined, INCOMPLETE_NEXT);
  }

  step(STEPS[2]);

  try {
    await reconnect?.();
  } catch {
    return pendingOutcome("Installation repaired", SAVED_NEXT, [
      "The gateway did not accept this Pi yet.",
    ]);
  }

  return {
    ok: true,
    headline: "✓ Installation repaired",
    facts: [],
    next: "Your settings and this session were kept. Choose Status to check the connection.",
    technical: [
      "Owned metadata committed. No runtime/nonce/state was replaced and no control request was sent. Remote readiness must be checked separately.",
    ],
  };
}

const UPDATE_STEPS = [
  "Getting the verified gateway",
  "Updating the install record",
  "Checking whether to restart the gateway",
  "Reconnecting this Pi",
] as const;

async function installedVersion(executable: string): Promise<string | undefined> {
  try {
    return await gatewayVersion(executable);
  } catch {
    return undefined;
  }
}

type Update = {
  readonly agentDir: string;
  readonly owned: Owned;
  readonly pinned: string;
  readonly control: GatewayControl;
  readonly reconnect: Reconnect | undefined;
};

async function updateWork(update: Update, backend: SetupBackend, step: Step): Promise<Outcome> {
  const { agentDir, owned } = update;
  step(UPDATE_STEPS[0]);

  let committed: Owned["record"];

  try {
    committed = await applyRepair(agentDir, owned, backend, (message) => {
      step(message.startsWith("Acquiring") ? UPDATE_STEPS[0] : UPDATE_STEPS[1]);
    });
  } catch (error) {
    return failedWith("Update failed", error instanceof Error ? error : undefined, INCOMPLETE_NEXT);
  }

  return finishUpdate(update, committed, step);
}

async function finishUpdate(update: Update, setup: Owned["record"], step: Step): Promise<Outcome> {
  const { agentDir, pinned, control, reconnect } = update;

  try {
    step(UPDATE_STEPS[2]);
    const restart = await restartAndConnect({ agentDir, setup, control }, async (config) => {
      step(UPDATE_STEPS[3]);
      if (reconnect === undefined) {
        throw new NotActiveError("Open a new Pi session to connect with the saved settings.");
      }

      await reconnect(true, { config, setup });
    });

    return {
      ok: true,
      headline: `✓ Gateway ${pinned} installed`,
      facts: [],
      next: `${restart.notice ?? "This Pi is connected."} ${LIVE_VERSION_UNKNOWN}`,
      technical: [restart.detail, "No settings or keys changed; nothing was resent."],
    };
  } catch (error) {
    const next =
      error instanceof NotActiveError
        ? error.message
        : refusalText(error instanceof Error ? error : undefined, SAVED_NEXT);

    return pendingOutcome(`Gateway ${pinned} installed`, next);
  }
}

export async function updateRoute(
  agentDir: string,
  pinned: string | undefined,
  acquisition: (remote: boolean) => Promise<Acquisition>,
  control: GatewayControl,
  reconnect: Reconnect | undefined,
): Promise<UpdateOffer | undefined> {
  const owned = await inspectOwned(agentDir);

  if (
    pinned === undefined ||
    owned === undefined ||
    owned.ledger !== undefined ||
    !(await healthy(owned))
  ) {
    return undefined;
  }

  const installed = await installedVersion(owned.record.executable);

  if (installed === undefined || !olderGatewayVersion(installed, pinned)) {
    return undefined;
  }

  const route = await acquisition(owned.remote);
  const { backend } = route;
  const update: Update = { agentDir, owned, pinned, control, reconnect };

  return {
    installed,
    pinned,
    screen: (progress) =>
      actionForm({
        title: "Update gateway",
        note: `Gateway ${installed} is installed; this version of pi-peers pins ${pinned}. Update installs the verified ${pinned} and asks the shared gateway to restart once only if its machine name matches.`,
        details: () =>
          withTechnical(
            [
              `Update downloads or builds the verified gateway ${pinned} and records it as this setup's program.`,
              "Settings and keys are kept. If the machine name changed, close the Pi sessions using this socket and reopen Pi to use the new program.",
            ],
            [
              route.description,
              `Same crash-safe install-record update as repair (repair.json ledger, no previous copy kept). Update does not delete the old program; the next gateway start removes its install folder once no setup record names it and it is over an hour old.`,
            ],
          ),
        detailsDescription: "What updating downloads, changes and restarts.",
        consent: () => ({
          label: "Update gateway",
          action: "Update",
          gate:
            backend === undefined
              ? { kind: "blocked", reason: route.blocked ?? "no verified gateway download" }
              : { kind: "ready", value: backend },
          description: `Install ${pinned}, restart the gateway once if its machine name matches, and reconnect this Pi.`,
          blockedHelp: BLOCKED_HELP,
          run: (chosen) => {
            progress("Updating", UPDATE_STEPS, async (step) => updateWork(update, chosen, step));
          },
        }),
      }),
  };
}

export type RepairRoute = {
  readonly blocked: boolean;
  readonly screen: (progress: Progress) => Screen;
};

export async function repairRoute(
  agentDir: string,
  acquisition: (remote: boolean) => Promise<Acquisition>,
  reconnect?: Reconnect,
  requireRemote = false,
): Promise<RepairRoute | undefined> {
  const owned = await inspectOwned(agentDir, requireRemote);

  if (owned === undefined || (owned.ledger === undefined && (await healthy(owned)))) {
    return undefined;
  }

  const route: Acquisition =
    owned.ledger === undefined
      ? await acquisition(owned.remote)
      : {
          description: `Resume already reviewed owned repair using ${owned.ledger.nextInstalled.executable}, rechecking its recorded SHA256.`,
          backend: { acquire: async () => owned.ledger?.nextInstalled.executable ?? "" },
        };

  const { backend } = route;

  return {
    blocked: backend === undefined,
    screen: (progress) =>
      actionForm({
        title: "Setup",
        note: requireRemote
          ? "Linking a remote computer needs a newer gateway program that supports Tailscale. Repair installs a verified one first; your settings and this session are kept."
          : "The gateway program setup installed is missing, changed or too old. Repair replaces only that program; your settings and this session are kept.",
        details: () =>
          withTechnical(
            [
              owned.ledger === undefined
                ? "Repair downloads or builds a verified gateway for this setup."
                : "Repair checks the saved gateway before reuse. No download is needed.",
              "Settings and this session are kept. Nothing is restarted.",
            ],
            [route.description, REPAIR_TECHNICAL(owned)],
          ),
        detailsDescription: "What repair changes and keeps.",
        consent: () => ({
          label: "Repair installation",
          action: "Repair",
          gate:
            backend === undefined
              ? { kind: "blocked", reason: "no verified gateway download" }
              : { kind: "ready", value: backend },
          description: "Replace only the gateway program, then reconnect this Pi.",
          blockedHelp: BLOCKED_HELP,
          run: (chosen) => {
            progress("Repairing", STEPS, async (step) =>
              repairWork(agentDir, owned, chosen, reconnect, step),
            );
          },
        }),
      }),
  };
}

async function repairLedger(
  owned: Owned,
  backend: SetupBackend,
  progress: (message: string) => void,
): Promise<Ledger> {
  if (owned.ledger !== undefined) {
    return owned.ledger;
  }

  const executable = await backend.acquire(
    join(owned.paths.directory, `repair-install-${randomBytes(12).toString("hex")}`),
    progress,
  );

  const sha256 = await executableDigest(executable);

  return {
    version: 1,
    beforeMetadataSha256: digest(owned.metadata),
    beforeInstalledSha256: digest(owned.installed),
    nextManaged: { ...owned.record, executable, executableSha256: sha256 },
    nextInstalled: { executable, sha256 },
  };
}

async function applyRepair(
  agentDir: string,
  owned: Owned,
  backend: SetupBackend,
  progress: (message: string) => void,
): Promise<Owned["record"]> {
  const ledger = await repairLedger(owned, backend, progress);
  const executable = ledger.nextInstalled.executable;

  if ((await executableDigest(executable)) !== ledger.nextInstalled.sha256) {
    throw new Error("The new gateway program changed before it ran; it was not run");
  }

  await validateExecutable(
    executable,
    owned.remote ? GATEWAY_REMOTE_SETUP_CAPABILITIES : GATEWAY_LOCAL_SETUP_CAPABILITIES,
  );
  return withSetupLock(owned.paths.lock, executable, async () => {
    const current = await inspectOwned(agentDir);

    if (
      current === undefined ||
      digest(current.metadata) !== digest(owned.metadata) ||
      digest(current.installed) !== digest(owned.installed)
    ) {
      throw SETTINGS_CHANGED();
    }

    const journal = join(owned.paths.directory, "repair.json");

    if (owned.ledger === undefined) {
      await createPrivate(journal, json(ledger));
    }

    if (digest(current.metadata) !== digest(json(ledger.nextManaged))) {
      await replaceOwned(
        owned.paths.metadata,
        ledger.beforeMetadataSha256,
        json(ledger.nextManaged),
      );
    }

    if (digest(current.installed) !== digest(json(ledger.nextInstalled))) {
      await replaceOwned(
        owned.paths.installed,
        ledger.beforeInstalledSha256,
        json(ledger.nextInstalled),
      );
    }

    await durableUnlink(journal);

    return ledger.nextManaged;
  });
}
