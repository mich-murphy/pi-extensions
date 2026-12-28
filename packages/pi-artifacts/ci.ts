import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Schema } from "effect";
import { bundle } from "./bundle.ts";
import { requestToken } from "./connect.ts";
import { place } from "./destinations.ts";
import { cleanTitle } from "./publish.ts";
import { findSecrets } from "./scan.ts";
import { openService } from "./service.ts";
import type { Publication, Service, Settings } from "./service.ts";
import { sessionExporter } from "./session.ts";
import { takeSnapshot } from "./snapshot.ts";
import type { Exec } from "./snapshot.ts";

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT = 64 * 1024 * 1024;
const USAGE =
  "Usage: node ci.ts <service URL> <path> [--id ID [--replace-all] | --title TEXT --visibility private|organization --lifetime-days DAYS] [--notes TEXT]";

const decodeCommand = Schema.decodeUnknownSync(
  Schema.Struct({
    url: Schema.String.check(
      Schema.isPattern(/^(?:https:\/\/[a-z\d.-]+(?::\d+)?|http:\/\/127\.0\.0\.1:\d+)$/u),
    ),
    path: Schema.String,
    id: Schema.optionalKey(Schema.String),
    title: Schema.optionalKey(Schema.String),
    notes: Schema.optionalKey(Schema.String),
    "replace-all": Schema.optionalKey(Schema.Boolean),
    visibility: Schema.optionalKey(Schema.Literals(["private", "organization"])),
    "lifetime-days": Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[1-9]\d{0,2}$/u))),
  }),
);
const decodeGitHubToken = Schema.decodeUnknownSync(Schema.Struct({ value: Schema.String }));

type Command = ReturnType<typeof decodeCommand>;

const run: Exec = async (command, args, options) => {
  const { signal, status, stderr, stdout } = spawnSync(command, args, {
    cwd: options?.cwd,
    timeout: options?.timeout,
    encoding: "utf8",
    maxBuffer: MAX_OUTPUT,
  });

  return { stdout, stderr, code: status ?? 127, killed: signal !== null, truncated: false };
};

function readCommand(): Command {
  const text = { type: "string" } as const;

  try {
    const { positionals, values } = parseArgs({
      allowPositionals: true,
      options: {
        id: text,
        title: text,
        notes: text,
        visibility: text,
        "lifetime-days": text,
        "replace-all": { type: "boolean" },
      },
    });
    const [url, path, ...rest] = positionals;

    if (rest.length > 0) {
      throw new Error("Too many arguments.");
    }

    return decodeCommand({ ...values, url, path });
  } catch {
    throw new Error(USAGE);
  }
}

async function readGitHubToken(audience: string): Promise<string> {
  const { ACTIONS_ID_TOKEN_REQUEST_TOKEN: secret, ACTIONS_ID_TOKEN_REQUEST_URL: endpoint } =
    process.env;

  if (secret === undefined || endpoint === undefined) {
    throw new Error("Run this in a GitHub Actions job that has the id-token: write permission.");
  }

  const target = new URL(endpoint);
  target.searchParams.set("audience", audience);
  const response = await fetch(target, {
    headers: { authorization: `Bearer ${secret}` },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`GitHub refused to issue a workflow token with status ${response.status}.`);
  }

  return decodeGitHubToken(await response.json()).value;
}

async function chooseSettings(
  { "lifetime-days": days, title, visibility }: Command,
  fallbackTitle: string,
  service: Service,
): Promise<Settings> {
  const defaults = await service.readDefaults();

  return {
    title: cleanTitle(title ?? fallbackTitle),
    visibility: visibility ?? defaults.visibility,
    lifetimeDays: days === undefined ? defaults.lifetimeDays : Number(days),
  };
}

async function chooseTarget(
  command: Command,
  title: string,
  service: Service,
): Promise<Publication["target"]> {
  const { id, "lifetime-days": days, visibility } = command;

  if (id === undefined) {
    return chooseSettings(command, title, service);
  }

  if ([command.title, days, visibility].some((value) => value !== undefined)) {
    throw new Error(USAGE);
  }

  return { artifactId: id, remove: [], replaceAll: command["replace-all"] ?? false };
}

const command = readCommand();
const { notes = "", path, url } = command;
const named = resolve(path);
const placement = await place(
  named,
  [{ name: "this checkout", url, roots: [process.cwd()] }],
  homedir(),
);
const snapshot = await takeSnapshot(named, placement, run);
const findings = await findSecrets(snapshot.files, run);

if (findings.length > 0) {
  const places = findings.map((finding) => `${finding.path}:${finding.line} (${finding.rule})`);
  throw new Error(`Nothing was published. Gitleaks found possible secrets: ${places.join(", ")}`);
}

const { entry, files, title } = await bundle(
  basename(named),
  snapshot,
  sessionExporter(run, undefined),
);

if (entry === undefined) {
  throw new Error("That folder has no index.html, index.md or other index file. Add one first.");
}

const token = await requestToken(
  `${url}/api/workflow-token`,
  { token: await readGitHubToken(url) },
  AbortSignal.timeout(TIMEOUT_MS),
);
const service = openService(url, token);
const { artifactId } = await service.publish({
  target: await chooseTarget(command, title, service),
  entry,
  notes,
  files,
});
process.stdout.write(`${url}/a/${artifactId}\n`);
