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

export async function exists(path: string): Promise<boolean> {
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

async function hasBranch(repo: string, branch: string): Promise<boolean> {
  const found = await run("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repo,
  });

  return found.code === 0;
}

async function gitStep(cwd: string, args: ReadonlyArray<string>): Promise<string | undefined> {
  const ran = await run("git", args, { cwd });

  return ran.code === 0 ? undefined : `git ${args.join(" ")} failed: ${ran.stderr.trim()}`;
}

export type Removal = { readonly removed: Array<string>; readonly failed: Array<string> };

async function removeInRepo(record: WorkspaceRecord, removal: Removal): Promise<void> {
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
      await gitStep(record.repo, ["worktree", "remove", "--force", record.worktree]),
    );
  }

  const pruned = await gitStep(record.repo, ["worktree", "prune"]);

  if (pruned !== undefined) {
    removal.failed.push(pruned);
  }

  if (await hasBranch(record.repo, record.branch)) {
    note(`branch ${record.branch}`, await gitStep(record.repo, ["branch", "-D", record.branch]));
  }
}

export async function removeWorkspace(record: WorkspaceRecord): Promise<Removal> {
  const removal: Removal = { removed: [], failed: [] };

  if (await exists(record.repo)) {
    await removeInRepo(record, removal);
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

async function sweepRun(trace: string): Promise<string | undefined> {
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

  const { removed, failed } = await removeWorkspace(record);

  if (failed.length > 0) {
    return `Couldn't sweep run ${runName}, so the next run tries again: ${failed.join("; ")}\n`;
  }

  await unlink(file);

  return removed.length === 0
    ? `Swept run ${runName}: its worktree, branch and temp dir were already gone.\n`
    : `Swept run ${runName}: removed ${listed(removed)}.\n`;
}

export async function sweepKilledRuns(ledger: string, out: (text: string) => void): Promise<void> {
  const root = join(dirname(ledger), "triage");
  const runs = await readdir(root).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") {
      return [];
    }

    throw error;
  });

  for (const name of runs.toSorted((a, b) => a.localeCompare(b))) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- git worktree and branch changes in one repo must not overlap
    const said = await sweepRun(join(root, name));

    if (said !== undefined) {
      out(said);
    }
  }
}
