import { readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Option, Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { run } from "./triage-exec.ts";

const WorkspaceRecord = Schema.Struct({
  repo: Schema.String,
  worktree: Schema.String,
  branch: Schema.String,
});

export type WorkspaceRecord = typeof WorkspaceRecord.Type;

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(WorkspaceRecord));

const RECORD = "workspace.json";

export const TEMP_PREFIX = "pi-feedback-triage-";

export const BRANCH_PREFIX = "feedback-triage/";

export const CLEANUP_RESERVE = 60_000;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

export async function recordWorkspace(trace: string, record: WorkspaceRecord): Promise<void> {
  await writeFile(join(trace, RECORD), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export async function forgetWorkspace(trace: string): Promise<void> {
  await rm(join(trace, RECORD), { force: true });
}

function isTriageWorkspace(record: WorkspaceRecord): boolean {
  return (
    record.branch.startsWith(BRANCH_PREFIX) &&
    basename(record.worktree).startsWith("triage-") &&
    basename(dirname(record.worktree)).startsWith(TEMP_PREFIX)
  );
}

async function cleanupGit(cwd: string, deadline: number, args: ReadonlyArray<string>) {
  return run("git", args, { cwd, timeout: Math.max(1, Math.ceil(deadline - performance.now())) });
}

async function gitStep(
  cwd: string,
  deadline: number,
  args: ReadonlyArray<string>,
): Promise<string | undefined> {
  const ran = await cleanupGit(cwd, deadline, args);
  const why = ran.timedOut ? "timed out during cleanup" : `failed: ${ran.stderr.trim()}`;

  return ran.code === 0 && !ran.timedOut ? undefined : `git ${args.join(" ")} ${why}`;
}

export type Removal = { readonly removed: Array<string>; readonly failed: Array<string> };

async function removeInRepo(
  record: WorkspaceRecord,
  removal: Removal,
  deadline: number,
): Promise<void> {
  const note = (label: string, error: string | undefined): void => {
    if (error === undefined) {
      removal.removed.push(label);
    } else {
      removal.failed.push(error);
    }
  };

  if (await exists(record.worktree)) {
    note(
      `worktree ${record.worktree}`,
      await gitStep(record.repo, deadline, ["worktree", "remove", "--force", record.worktree]),
    );
  }

  const pruned = await gitStep(record.repo, deadline, ["worktree", "prune"]);

  if (pruned !== undefined) {
    removal.failed.push(pruned);
  }

  const branch = await cleanupGit(record.repo, deadline, [
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${record.branch}`,
  ]);

  if (branch.timedOut) {
    removal.failed.push(`Checking branch ${record.branch} timed out during cleanup`);
  } else if (branch.code === 0) {
    note(
      `branch ${record.branch}`,
      await gitStep(record.repo, deadline, ["branch", "-D", record.branch]),
    );
  } else if (branch.code !== 1 || branch.stderr !== "") {
    removal.failed.push(
      `Checking branch ${record.branch} failed (exit ${branch.code}): ${branch.stderr.trim()}`,
    );
  }
}

export async function removeWorkspace(
  record: WorkspaceRecord,
  limit = performance.now() + CLEANUP_RESERVE,
): Promise<Removal> {
  const removal: Removal = { removed: [], failed: [] };

  if (await exists(record.repo)) {
    await removeInRepo(record, removal, Math.min(limit, performance.now() + CLEANUP_RESERVE));
  }

  const temp = dirname(record.worktree);

  if (await exists(temp)) {
    await rm(temp, { recursive: true, force: true });
    removal.removed.push(`temp dir ${temp}`);
  }

  return removal;
}

function listed(items: ReadonlyArray<string>): string {
  const last = items.at(-1) ?? "";

  return items.length < 2 ? last : `${items.slice(0, -1).join(", ")} and ${last}`;
}

async function sweepRun(
  trace: string,
  requireOwner: () => Promise<void>,
): Promise<string | undefined> {
  const file = join(trace, RECORD);
  const text = await readFile(file, "utf8").catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT" || errnoCode(error) === "ENOTDIR") {
      return undefined;
    }

    throw error;
  });

  if (text === undefined) {
    return undefined;
  }

  const record = Option.getOrUndefined(decodeRecord(text));
  const runName = basename(trace);

  if (record === undefined || !isTriageWorkspace(record)) {
    return `Left run ${runName}: ${file} doesn't name a triage worktree, so nothing was removed.\n`;
  }

  await requireOwner();
  const { removed, failed } = await removeWorkspace(record);

  if (failed.length > 0) {
    return `Couldn't sweep run ${runName}, so the next run tries again: ${failed.join("; ")}\n`;
  }

  await unlink(file);

  return removed.length === 0
    ? `Swept run ${runName}: its worktree, branch and temp dir were already gone.\n`
    : `Swept run ${runName}: removed ${listed(removed)}.\n`;
}

export async function sweepKilledRuns(
  ledger: string,
  out: (text: string) => void,
  requireOwner: () => Promise<void>,
): Promise<void> {
  const root = join(dirname(ledger), "triage");
  const runs = await readdir(root).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }

    throw error;
  });

  for (const name of runs.toSorted((a, b) => a.localeCompare(b))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- git worktree and branch changes in one repo must not overlap
    const said = await sweepRun(join(root, name), requireOwner);

    if (said !== undefined) {
      out(said);
    }
  }
}
