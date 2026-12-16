import { Option, Schema } from "effect";
import { appendEvent, readLedger } from "./ledger.ts";
import type { LedgerEvent, Triage } from "./ledger.ts";
import { run } from "./triage-exec.ts";

const PullRequest = Schema.Struct({
  state: Schema.String,
  mergeCommit: Schema.NullOr(Schema.Struct({ oid: Schema.String })),
});

const decodePullRequest = Schema.decodeUnknownOption(Schema.fromJsonString(PullRequest));

type Opened = Triage & { readonly pr: string; readonly verdict: { readonly decision: "fix" } };

function isOpened(event: LedgerEvent): event is Opened {
  return (
    event.type === "triage" &&
    event.outcome === "pr-opened" &&
    event.pr !== undefined &&
    event.verdict?.decision === "fix"
  );
}

function awaitingMerge(events: ReadonlyArray<LedgerEvent>): ReadonlyArray<Opened> {
  const resolvedAfter = (row: Opened): boolean =>
    events.some(
      (event) => event.type === "resolve" && event.group === row.group && event.at > row.at,
    );

  return events.filter((event) => isOpened(event)).filter((row) => !resolvedAfter(row));
}

export type SyncOptions = {
  readonly ledger: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
};

const resolvedKey = (group: string, commit: string): string => `${group}\n${commit}`;

const syncing = new Map<string, Promise<unknown>>();

async function mergeCommitOf(row: Opened, options: SyncOptions): Promise<string | undefined> {
  const viewed = await run("gh", ["pr", "view", row.pr, "--json", "state,mergeCommit"], {
    cwd: options.cwd,
    env: options.env,
  });
  const pr = Option.getOrUndefined(decodePullRequest(viewed.stdout));
  const commit = pr?.mergeCommit?.oid;

  if (viewed.code !== 0 || pr?.state !== "MERGED" || commit === undefined) {
    options.out(`${row.group}: ${row.pr} is ${pr?.state.toLowerCase() ?? "unknown"}.\n`);

    return undefined;
  }

  return commit;
}

async function syncOnce(options: SyncOptions): Promise<number> {
  const { events } = await readLedger(options.ledger);
  const resolved = new Set(
    events.flatMap((event) =>
      event.type === "resolve" ? [resolvedKey(event.group, event.commit)] : [],
    ),
  );
  let count = 0;

  for (const row of awaitingMerge(events)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one gh call at a time keeps within GitHub's rate limit
    const commit = await mergeCommitOf(row, options);

    if (commit !== undefined && !resolved.has(resolvedKey(row.group, commit))) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- rows are appended in ledger order
      await appendEvent(options.ledger, {
        type: "resolve",
        group: row.group,
        commit,
        layer: row.verdict.layer,
      });
      resolved.add(resolvedKey(row.group, commit));
      options.out(`Resolved ${row.group} with ${commit} (${row.verdict.layer}).\n`);
      count += 1;
    }
  }

  options.out(`${count} merged.\n`);

  return count;
}

export async function syncTriage(options: SyncOptions): Promise<number> {
  const before = syncing.get(options.ledger) ?? Promise.resolve();
  const next = before.then(
    async () => syncOnce(options),
    async () => syncOnce(options),
  );
  syncing.set(options.ledger, next);

  try {
    return await next;
  } finally {
    if (syncing.get(options.ledger) === next) {
      syncing.delete(options.ledger);
    }
  }
}
