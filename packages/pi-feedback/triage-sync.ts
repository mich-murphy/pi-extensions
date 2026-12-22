import { Option, Schema } from "effect";
import { appendEvent, readLedger } from "./ledger.ts";
import type { LedgerEvent, Triage } from "./ledger.ts";
import { isClosing } from "./queue.ts";
import { run } from "./triage-exec.ts";
import { withTriageLock } from "./triage-lock.ts";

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

function awaitsMerge(row: Opened, events: ReadonlyArray<LedgerEvent>): boolean {
  return !events.some(
    (event) => isClosing(event) && event.group === row.group && event.at > row.at,
  );
}

export type SyncOptions = {
  readonly ledger: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
};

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

async function syncOnce(options: SyncOptions, requireOwner: () => Promise<void>): Promise<number> {
  const { events } = await readLedger(options.ledger);
  const opened = events.filter((event) => isOpened(event));
  const own = new Set<string>();

  const resolveMerge = async (row: Opened, commit: string): Promise<void> => {
    const { group, verdict } = row;
    const { events: latest } = await readLedger(options.ledger);
    const others = latest.filter((event) => !own.has(event.id));
    const named = latest.some(
      (event) => event.type === "resolve" && event.group === group && event.commit === commit,
    );

    if (named || !awaitsMerge(row, others)) {
      return;
    }

    await requireOwner();
    const { layer } = verdict;
    const resolved = await appendEvent(options.ledger, { type: "resolve", group, commit, layer });
    own.add(resolved.id);
    options.out(`Resolved ${group} with ${commit} (${layer}).\n`);
  };

  for (const row of opened.filter((candidate) => awaitsMerge(candidate, events))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one gh call at a time keeps within GitHub's rate limit
    const commit = await mergeCommitOf(row, options);

    if (commit !== undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- rows are appended in ledger order
      await resolveMerge(row, commit);
    }
  }

  options.out(`${own.size} merged.\n`);

  return own.size;
}

export async function syncTriage(options: SyncOptions): Promise<number> {
  return withTriageLock(options.ledger, "sync", options.out, async (requireOwner) =>
    syncOnce(options, requireOwner),
  );
}
