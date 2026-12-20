import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readLedger } from "./ledger.ts";
import type { LedgerEvent, Triage } from "./ledger.ts";
import { isTriageBusy } from "./triage-lock.ts";
import { isTriageFailed, isTriageStopped, runTriage } from "./triage-run.ts";
import { syncTriage } from "./triage-sync.ts";

export const TRIAGE_USAGE = `  pi-feedback triage [--group <group>] [--dry-run] [--model <provider/id>]
  pi-feedback triage sync
  pi-feedback triage log [--json]
  pi-feedback triage --help
`;

const REPO = fileURLToPath(new URL("../..", import.meta.url));

export type TriageIo = {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly ledger: string;
};

type RunFlags = { group?: string; model?: string; dryRun: boolean };

function parseFlags(args: ReadonlyArray<string>): RunFlags | undefined {
  const flags: RunFlags = { dryRun: false };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const value = args[index + 1];

    if (arg === "--dry-run") {
      flags.dryRun = true;
    } else if ((arg === "--group" || arg === "--model") && value !== undefined) {
      flags[arg === "--group" ? "group" : "model"] = value;
      index += 1;
    } else {
      return undefined;
    }
  }

  return flags;
}

function verdictText(verdict: Triage["verdict"]): string {
  if (verdict === undefined) {
    return "-";
  }

  if (verdict.decision === "fix") {
    return `fix ${verdict.layer}: ${verdict.summary}`;
  }

  if (verdict.decision === "not-ours") {
    return `not-ours ${verdict.belongsTo}: ${verdict.reason}`;
  }

  if (verdict.decision === "upstream") {
    return `upstream ${verdict.package}: ${verdict.title}`;
  }

  if (verdict.decision === "cannot-reproduce") {
    return `cannot-reproduce: missing ${verdict.missing}`;
  }

  return verdict.decision === "duplicate"
    ? `duplicate of ${verdict.of}`
    : `needs-human: ${verdict.question}`;
}

function logLine(row: Triage): string {
  return [row.at, row.group, row.outcome, row.model, row.pr ?? "-", verdictText(row.verdict)]
    .join("  ")
    .replaceAll(/[\p{Cc}]+/gu, " ");
}

function isTriage(event: LedgerEvent): event is Triage {
  return event.type === "triage";
}

async function log(args: ReadonlyArray<string>, io: TriageIo): Promise<number> {
  if (args.some((arg) => arg !== "--json")) {
    io.err(TRIAGE_USAGE);

    return 2;
  }

  const { events } = await readLedger(io.ledger);
  const rows = events.filter((event) => isTriage(event)).toReversed();

  if (args.includes("--json")) {
    io.out(`${JSON.stringify(rows, null, 2)}\n`);
  } else {
    io.out(
      rows.length === 0 ? "No triage runs.\n" : `${rows.map((row) => logLine(row)).join("\n")}\n`,
    );
  }

  return 0;
}

async function locked(io: TriageIo, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    if (isTriageBusy(error) || isTriageFailed(error)) {
      io.err(`${error.message}\n`);

      return 1;
    }

    if (isTriageStopped(error)) {
      io.err(`${error.message}\n`);

      return error.signal === "SIGINT" ? 130 : 143;
    }

    throw error;
  }
}

async function runCommand(flags: RunFlags, io: TriageIo): Promise<number> {
  const row = await runTriage({
    ledger: io.ledger,
    agentDir: dirname(dirname(io.ledger)),
    repo: REPO,
    group: flags.group,
    model: flags.model,
    dryRun: flags.dryRun,
    env: process.env,
    out: io.out,
  });

  return row === undefined ||
    row.outcome === "pr-opened" ||
    row.outcome === "recorded" ||
    row.outcome === "dry-run"
    ? 0
    : 1;
}

export async function triageCommand(args: ReadonlyArray<string>, io: TriageIo): Promise<number> {
  const [first, ...rest] = args;

  if (first === "--help" && rest.length === 0) {
    io.out(`${TRIAGE_USAGE}
Triage can send redacted session excerpts to your model provider. It saves local traces that can contain sensitive data.
Even --dry-run can fetch the repository, run installation scripts, call the provider and update the ledger.
For a fix, triage runs npm run check and commits passing changes in a temporary worktree.
By default, triage pushes the fix and opens a pull request. With --dry-run, it does not push or open a pull request.
Triage sync checks GitHub before recording merged fixes.
`);

    return 0;
  }

  if (first === "log") {
    return log(rest, io);
  }

  if (first === "sync") {
    if (rest.length > 0) {
      io.err(TRIAGE_USAGE);

      return 2;
    }

    return locked(io, async () => {
      await syncTriage({ ledger: io.ledger, cwd: REPO, env: process.env, out: io.out });

      return 0;
    });
  }

  const flags = parseFlags(args);

  if (flags === undefined) {
    io.err(TRIAGE_USAGE);

    return 2;
  }

  return locked(io, async () => runCommand(flags, io));
}
