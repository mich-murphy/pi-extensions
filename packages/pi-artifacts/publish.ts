import { realpath } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { errnoCode } from "../shared/errno.ts";
import { bundle } from "./bundle.ts";
import type { Bundle } from "./bundle.ts";
import { place, resolvePath } from "./destinations.ts";
import type { Destination, Placement } from "./destinations.ts";
import { findSecrets } from "./scan.ts";
import type { Artifact, Publication, Service, Settings } from "./service.ts";
import { sessionExporter } from "./session.ts";
import type { SignIn } from "./sign-in.ts";
import { takeSnapshot } from "./snapshot.ts";
import type { Exec, Snapshot } from "./snapshot.ts";

const SHOWN = 8;
const TITLE_LIMIT = /^.{0,200}/su;

export type PublishOptions = Partial<Settings> & {
  readonly path: string;
  readonly id?: string;
  readonly notes?: string;
  readonly keepOtherFiles?: boolean;
  readonly baseVersion?: number;
};

export type PublishContext = {
  readonly cwd: string;
  readonly home: string;
  readonly sessionFile: string | undefined;
  readonly destinations: ReadonlyArray<Destination>;
  readonly exec: Exec;
  readonly signIn: SignIn;
  readonly ui: Pick<ExtensionContext["ui"], "confirm" | "notify">;
  readonly signal: AbortSignal | undefined;
};

export type Published = {
  readonly id: string;
  readonly version: number;
  readonly title: string;
  readonly visibility: Settings["visibility"];
  readonly lifetimeDays: number;
  readonly url: string;
  readonly skipped: ReadonlyArray<string>;
};

type Plan = Settings & {
  readonly target: Publication["target"];
  readonly entry: string;
  readonly heading: string;
  readonly removed: ReadonlyArray<string>;
};

export function plain(text: string): string {
  return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
}

export function cleanTitle(text: string): string {
  const title = TITLE_LIMIT.exec(plain(text.toWellFormed()))?.[0] ?? "";

  return title === "" ? "Untitled" : title;
}

export function describeAudience(visibility: Settings["visibility"], company: string): string {
  return visibility === "private" ? "only the owner and admins" : `everyone in ${company}`;
}

export async function askPerson(
  ui: PublishContext["ui"],
  title: string,
  message: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const agreed = await ui.confirm(title, message, signal === undefined ? {} : { signal });

  if (!agreed) {
    throw new Error("The user didn't agree, so nothing changed. Don't try again unless they ask.");
  }
}

function shorten(items: ReadonlyArray<string>): string {
  const more = items.length > SHOWN ? `, and ${items.length - SHOWN} more` : "";

  return `${items
    .slice(0, SHOWN)
    .map((item) => plain(item))
    .join(", ")}${more}`;
}

function formatSize(files: Bundle["files"]): string {
  let bytes = 0;

  for (const file of files) {
    bytes += file.bytes.byteLength;
  }

  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function isCurrentSession(named: string, sessionFile: string | undefined): Promise<boolean> {
  if (sessionFile === undefined) {
    return false;
  }

  try {
    return (await realpath(named)) === (await realpath(sessionFile));
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return false;
    }

    throw error;
  }
}

async function locate(named: string, context: PublishContext): Promise<Placement> {
  const { cwd, destinations, home, sessionFile } = context;

  if (!(await isCurrentSession(named, sessionFile))) {
    return place(named, destinations, home);
  }

  const { destination } = await place(cwd, destinations, home);
  const path = await realpath(named);

  return { destination, path, base: dirname(path), repository: undefined };
}

async function planNew(
  options: PublishOptions,
  content: Bundle,
  service: Service,
  signal: AbortSignal | undefined,
): Promise<Plan> {
  if (options.keepOtherFiles === true || options.baseVersion !== undefined) {
    throw new Error("That option needs the id of the artifact to update.");
  }

  if (content.entry === undefined) {
    throw new Error("That folder has no index.html, index.md or other index file. Add one first.");
  }

  const defaults = await service.readDefaults(signal);
  const settings = {
    title: cleanTitle(options.title ?? content.title),
    visibility: options.visibility ?? defaults.visibility,
    lifetimeDays: options.lifetimeDays ?? defaults.lifetimeDays,
  } as const;

  return {
    ...settings,
    target: settings,
    entry: content.entry,
    heading: `New artifact: ${settings.title}`,
    removed: [],
  };
}

async function findRemoved(
  { id, version }: Artifact,
  { files }: Bundle,
  service: Service,
  signal: AbortSignal | undefined,
): Promise<ReadonlyArray<string>> {
  const kept = new Set(files.map(({ path }) => path));
  const paths = await service.readPaths(id, version, signal);

  return paths.filter((path) => !kept.has(path));
}

async function planVersion(
  id: string,
  options: PublishOptions,
  content: Bundle,
  service: Service,
  signal: AbortSignal | undefined,
): Promise<Plan> {
  if ([options.title, options.visibility, options.lifetimeDays].some((it) => it !== undefined)) {
    throw new Error("Use artifacts_update to change the title, visibility or lifetime.");
  }

  const keepOtherFiles = options.keepOtherFiles ?? false;
  const artifact = await service.read(id, signal);
  const { lifetimeDays, title, version, visibility } = artifact;
  const { baseVersion = version } = options;

  if (baseVersion !== version) {
    throw new Error(
      `These files came from version ${baseVersion}, but the latest is version ${version}. Get that one with artifacts_download and combine the changes. Then publish with baseVersion ${version}.`,
    );
  }

  const versions = keepOtherFiles ? await service.readVersions(id, signal) : [];
  const current = versions.find(({ number }) => number === version)?.entry;
  const entry = current ?? content.entry;

  if (entry === undefined) {
    throw new Error("That folder has no index.html, index.md or other index file. Add one first.");
  }

  return {
    title,
    visibility,
    lifetimeDays,
    target: { artifactId: id, keepOtherFiles, baseVersion },
    entry,
    heading: `Version ${version + 1} of ${plain(title)}${keepOtherFiles ? ", keeping its other files" : ""}`,
    removed: keepOtherFiles ? [] : await findRemoved(artifact, content, service, signal),
  };
}

function describePlan(
  plan: Plan,
  content: Bundle,
  snapshot: Snapshot,
  { destination, path }: Placement,
): string {
  const { files, hasSession, outsideHosts } = content;
  const { ignoredByGit, skipped } = snapshot;

  return [
    plan.heading,
    `Who can see it: ${describeAudience(plan.visibility, destination.name)}`,
    `Expires in: ${plan.lifetimeDays} days`,
    `From: ${plain(path)}`,
    `Files (${files.length}, ${formatSize(files)}): ${shorten(files.map((file) => file.path))}`,
    plan.removed.length === 0 ? "" : `Removes from the current version: ${shorten(plan.removed)}`,
    skipped.length === 0 ? "" : `Left out: ${shorten(skipped)}`,
    ignoredByGit ? "Warning: Git ignores this file or folder." : "",
    hasSession ? "Warning: a Pi session includes tool output, which may hold private data." : "",
    outsideHosts.length === 0
      ? ""
      : `Warning: the viewer blocks content from ${shorten(outsideHosts)}.`,
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export async function publish(
  options: PublishOptions,
  context: PublishContext,
): Promise<Published> {
  const { cwd, exec, home, signIn, signal, ui } = context;
  const named = resolvePath(options.path, cwd, home);
  const placement = await locate(named, context);
  const { destination } = placement;
  const snapshot = await takeSnapshot(named, placement, exec);
  const findings = await findSecrets(snapshot.files, exec, signal);

  if (findings.length > 0) {
    await askPerson(
      ui,
      "Publish possible secrets?",
      `Gitleaks found: ${shorten(findings.map(({ line, path, rule }) => `${path}:${line} (${rule})`))}`,
      signal,
    );
  }

  const content = await bundle(basename(named), snapshot, sessionExporter(exec, signal));
  const service = await signIn(destination, ui, signal);
  const plan = await (options.id === undefined
    ? planNew(options, content, service, signal)
    : planVersion(options.id, options, content, service, signal));
  await askPerson(
    ui,
    `Publish to ${destination.name}?`,
    describePlan(plan, content, snapshot, placement),
    signal,
  );
  const { artifactId, version } = await service.publish(
    { target: plan.target, entry: plan.entry, notes: options.notes ?? "", files: content.files },
    signal,
  );

  return {
    id: artifactId,
    version,
    title: plan.title,
    visibility: plan.visibility,
    lifetimeDays: plan.lifetimeDays,
    url: `${destination.url}/a/${artifactId}`,
    skipped: snapshot.skipped,
  };
}
