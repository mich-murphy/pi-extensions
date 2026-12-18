import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Result } from "effect";
import type { Types } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { appendEvent, cleanLedgerText, readLedger } from "./ledger.ts";
import type { EventDraft, Triage, TriageVerdict } from "./ledger.ts";
import { digest, gatherEvidence, promptVersion, renderPrompt } from "./triage-evidence.ts";
import type { EvidenceBundle } from "./triage-evidence.ts";
import { git, run } from "./triage-exec.ts";
import { withTriageLock } from "./triage-lock.ts";
import {
  DEFAULT_PROVIDER,
  DEFAULT_SEARCH,
  latestSol,
  parseModelList,
  providerExtensions,
  splitModel,
} from "./triage-model.ts";
import type { ExtensionSource } from "./triage-model.ts";
import { selectCandidate } from "./triage-select.ts";
import type { Candidate } from "./triage-select.ts";
import { EMPTY_STREAM, foldEvent, gaveUp } from "./triage-stream.ts";
import type { StreamState } from "./triage-stream.ts";
import {
  BRANCH_PREFIX,
  forgetWorkspace,
  recordWorkspace,
  removeWorkspace,
  sweepKilledRuns,
  TEMP_PREFIX,
} from "./triage-sweep.ts";
import { decodeVerdict, TRIAGE_ENV, TRIAGE_OWNER_ENV, TRIAGE_TOOL } from "./triage-verdict.ts";

const TEMPLATE = fileURLToPath(new URL("prompts/triage.md", import.meta.url));
const OWN_EXTENSION = "packages/pi-feedback/index.ts";
const EXTRA_EXTENSIONS = "PI_FEEDBACK_TRIAGE_EXTENSIONS";
const BASE = "origin/main";
const RUN_TIMEOUT = 30 * 60_000;
const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", TRIAGE_TOOL];

export type TriageOptions = {
  readonly ledger: string;
  readonly agentDir: string;
  readonly repo: string;
  readonly group: string | undefined;
  readonly model: string | undefined;
  readonly dryRun: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
};

type Workspace = {
  readonly runId: string;
  readonly trace: string;
  readonly worktree: string;
  readonly branch: string;
};

type Selection = {
  readonly candidate: Candidate;
  readonly ledgerDigest: string;
};

type Prepared = Selection & {
  readonly model: string;
  readonly extensions: ReadonlyArray<string>;
  readonly promptVersion: string;
};

type CommitMessage = { readonly subject: string; readonly body: string };

type Applied = { readonly outcome: Triage["outcome"]; readonly pr?: string };

class TriageStopped extends Error {
  readonly _tag = "TriageStopped" as const;
}

class TriageInstallFailed extends Error {
  readonly _tag = "TriageInstallFailed" as const;
}

export function isTriageInstallFailed(error: unknown): error is Error {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "TriageInstallFailed"
  );
}

export function isTriageStopped(error: unknown): error is Error {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "TriageStopped"
  );
}

function checkStopped(stop: AbortSignal): void {
  if (stop.aborted) {
    throw new TriageStopped("Triage was stopped by SIGTERM; its workspace was removed.");
  }
}

async function readText(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function readSources(
  repo: string,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<ExtensionSource>> {
  const listed = await git(repo, ["ls-files", "--", "packages/pi-*/index.ts"]);
  const own = listed
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => join(repo, line));
  const extra = (env[EXTRA_EXTENSIONS] ?? "")
    .split(":")
    .filter((path) => path !== "")
    .map((path) => resolve(path));
  const paths = [...own, ...extra].filter((path) => path !== join(repo, OWN_EXTENSION));
  const texts = await Promise.all(paths.map(async (path) => readText(path)));

  return paths.map((path, index) => ({ path, text: texts[index] ?? "" }));
}

function piCli(workspace: Workspace): string {
  return join(
    workspace.worktree,
    "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  );
}

async function listModels(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  extensions: ReadonlyArray<string>,
  search: ReadonlyArray<string>,
): Promise<string> {
  const listed = await run(
    process.execPath,
    [
      piCli(workspace),
      "--offline",
      "--no-extensions",
      ...extensions.flatMap((path) => ["-e", path]),
      "--list-models",
      ...search,
    ],
    { cwd: workspace.worktree, env },
  );

  return listed.stdout;
}

async function chooseModel(
  options: TriageOptions,
  workspace: Workspace,
  sources: ReadonlyArray<ExtensionSource>,
): Promise<string> {
  if (options.model !== undefined) {
    return options.model;
  }

  const extensions = Result.getOrElse(
    providerExtensions(DEFAULT_PROVIDER, sources, new Set([DEFAULT_PROVIDER])),
    () => [],
  );
  const listed = await listModels(workspace, options.env, extensions, [DEFAULT_SEARCH]);
  const model = latestSol(parseModelList(listed));

  if (model === undefined) {
    throw new TypeError(
      `Pi lists no ${DEFAULT_PROVIDER} gpt-<version>-sol model. Log in to ${DEFAULT_PROVIDER}, or pass --model provider/id.`,
    );
  }

  return model;
}

async function extensionsFor(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  model: string,
  sources: ReadonlyArray<ExtensionSource>,
): Promise<ReadonlyArray<string>> {
  const provider = splitModel(model)?.provider;

  if (provider === undefined) {
    throw new TypeError(`--model must be provider/id, not ${model}.`);
  }

  let found = providerExtensions(provider, sources, new Set());

  if (Result.isFailure(found)) {
    const builtin = parseModelList(await listModels(workspace, env, [], []));
    found = providerExtensions(provider, sources, new Set(builtin.map((known) => known.provider)));
  }

  if (Result.isFailure(found)) {
    throw new TypeError(found.failure);
  }

  return [...found.success, join(workspace.worktree, OWN_EXTENSION)];
}

async function planWorkspace(options: TriageOptions, group: string): Promise<Workspace> {
  const runId = randomUUID();
  const trace = join(dirname(options.ledger), "triage", runId);
  await mkdir(trace, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const workspace = {
    runId,
    trace,
    worktree: join(scratch, `triage-${group}`),
    branch: `${BRANCH_PREFIX}${group}-${runId.slice(0, 8)}`,
  };
  await recordWorkspace(trace, {
    repo: options.repo,
    worktree: workspace.worktree,
    branch: workspace.branch,
  });

  return workspace;
}

async function openWorkspace(options: TriageOptions, workspace: Workspace): Promise<void> {
  const fetched = await run("git", ["fetch", "-q", "origin", "main"], {
    cwd: options.repo,
    env: { ...options.env, GIT_TERMINAL_PROMPT: "0" },
  });

  if (fetched.code !== 0) {
    options.out(`Could not fetch origin main, so the run uses the local ${BASE}.\n`);
  }

  await git(options.repo, [
    "worktree",
    "add",
    "-q",
    "-b",
    workspace.branch,
    workspace.worktree,
    BASE,
  ]);
}

async function installDependencies(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  stop: AbortSignal,
): Promise<void> {
  const args = ["ci", "--include=dev", "--no-audit", "--no-fund"];
  const log = join(workspace.trace, "install.log");
  const installed = await run("npm", args, {
    cwd: workspace.worktree,
    env,
    timeout: RUN_TIMEOUT,
    signal: stop,
  }).catch((error: unknown) => ({ code: 1, stdout: "", stderr: String(error) }));
  await writeFile(
    log,
    `$ npm ${args.join(" ")}\n${installed.stdout}${installed.stderr}\nexit ${installed.code}\n`,
    {
      mode: 0o600,
    },
  );
  checkStopped(stop);

  if (installed.code !== 0) {
    throw new TriageInstallFailed(`npm ci failed (exit ${installed.code}); see ${log}`);
  }
}

async function closeWorkspace(options: TriageOptions, workspace: Workspace): Promise<void> {
  const { failed } = await removeWorkspace({
    repo: options.repo,
    worktree: workspace.worktree,
    branch: workspace.branch,
  });

  if (failed.length === 0) {
    await forgetWorkspace(workspace.trace);
  } else {
    options.out(`Couldn't remove the workspace, so the next run sweeps it: ${failed.join("; ")}\n`);
  }
}

function piArgs(prepared: Prepared, workspace: Workspace, prompt: string): Array<string> {
  return [
    "--mode",
    "json",
    "--session-dir",
    join(workspace.trace, "session"),
    "--no-extensions",
    ...prepared.extensions.flatMap((path) => ["-e", path]),
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    "--offline",
    "--tools",
    TOOLS.join(","),
    "--model",
    prepared.model,
    "--",
    prompt,
  ];
}

async function runModel(
  options: TriageOptions,
  prepared: Prepared,
  workspace: Workspace,
  prompt: string,
  stop: AbortSignal,
): Promise<StreamState> {
  const controller = new AbortController();
  let state = EMPTY_STREAM;
  let pending = "";
  const fold = (line: string): void => {
    state = foldEvent(state, line.replace(/\r$/u, ""));

    if (gaveUp(state)) {
      controller.abort();
    }
  };
  const args = [piCli(workspace), ...piArgs(prepared, workspace, prompt)];
  const ran = await run(process.execPath, args, {
    cwd: workspace.worktree,
    env: {
      ...options.env,
      [TRIAGE_ENV]: "1",
      [TRIAGE_OWNER_ENV]: prepared.candidate.group.owner,
    },
    timeout: RUN_TIMEOUT,
    signal: AbortSignal.any([controller.signal, stop]),
    onStdout: (chunk) => {
      const lines = `${pending}${chunk}`.split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        fold(line);
      }
    },
  });
  fold(pending);
  await writeFile(join(workspace.trace, "events.jsonl"), ran.stdout, { mode: 0o600 });
  await writeFile(join(workspace.trace, "stderr.txt"), ran.stderr, { mode: 0o600 });

  return state;
}

function commitMessage(
  group: Candidate["group"],
  verdict: Extract<TriageVerdict, { decision: "fix" }>,
  prepared: Prepared,
  runId: string,
): CommitMessage {
  const scope = group.owner.replace(/^pi-/u, "");

  return {
    subject: `fix(${scope}): ${verdict.summary}`,
    body: [
      `Triage of feedback group ${group.id} at the ${verdict.layer} layer.`,
      "",
      `Model: ${prepared.model}`,
      `Prompt version: ${prepared.promptVersion}`,
      `Ledger digest: ${prepared.ledgerDigest}`,
      `Run: ${runId}`,
    ].join("\n"),
  };
}

async function runGates(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  stop: AbortSignal,
): Promise<boolean> {
  await git(workspace.worktree, ["add", "-A", "--", ".", ":(exclude)node_modules"]);
  const patch = await git(workspace.worktree, ["diff", "--cached", "HEAD"]);
  await writeFile(join(workspace.trace, "patch.diff"), patch, { mode: 0o600 });

  if (patch === "") {
    await writeFile(join(workspace.trace, "gates.log"), "The model changed no files.\n");

    return false;
  }

  const gate = await run("npm", ["run", "check"], {
    cwd: workspace.worktree,
    env,
    timeout: RUN_TIMEOUT,
    signal: stop,
  });
  checkStopped(stop);
  await writeFile(
    join(workspace.trace, "gates.log"),
    `$ npm run check\n${gate.stdout}${gate.stderr}\nexit ${gate.code}\n`,
    { mode: 0o600 },
  );

  return gate.code === 0;
}

async function openPullRequest(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  message: CommitMessage,
): Promise<string> {
  await git(workspace.worktree, ["push", "-q", "origin", `HEAD:refs/heads/${workspace.branch}`]);
  const created = await run(
    "gh",
    [
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      workspace.branch,
      "--title",
      message.subject,
      "--body",
      message.body,
    ],
    { cwd: workspace.worktree, env },
  );

  if (created.code !== 0) {
    throw new Error(`gh pr create failed: ${created.stderr.trim()}`);
  }

  return created.stdout.trim().split("\n").at(-1) ?? "";
}

function upstreamIssue(verdict: Extract<TriageVerdict, { decision: "upstream" }>): string {
  return `# ${verdict.title}\n\nPackage: ${verdict.package}\n\n${verdict.body}\n`;
}

async function applyVerdict(
  options: TriageOptions,
  prepared: Prepared,
  workspace: Workspace,
  verdict: TriageVerdict | undefined,
  stop: AbortSignal,
): Promise<Applied> {
  if (verdict === undefined) {
    return { outcome: "invalid-verdict" };
  }

  if (verdict.decision === "upstream") {
    await writeFile(join(workspace.trace, "upstream.md"), upstreamIssue(verdict), { mode: 0o600 });
  }

  if (verdict.decision !== "fix") {
    return { outcome: options.dryRun ? "dry-run" : "recorded" };
  }

  if (!(await runGates(workspace, options.env, stop))) {
    return { outcome: "gates-failed" };
  }

  const message = commitMessage(prepared.candidate.group, verdict, prepared, workspace.runId);
  await git(workspace.worktree, ["commit", "-q", "-m", message.subject, "-m", message.body]);

  if (options.dryRun) {
    return { outcome: "dry-run" };
  }

  return { outcome: "pr-opened", pr: await openPullRequest(workspace, options.env, message) };
}

function cleanVerdict(verdict: TriageVerdict): TriageVerdict {
  const cleaned: unknown = JSON.parse(JSON.stringify(verdict), (_key, value: unknown) =>
    typeof value === "string" ? cleanLedgerText(value) : value,
  );

  return Result.getOrElse(decodeVerdict(cleaned), () => verdict);
}

function triageDraft(
  prepared: Prepared,
  workspace: Workspace,
  state: StreamState,
  applied: Applied,
): EventDraft {
  const draft: Types.Mutable<Extract<EventDraft, { type: "triage" }>> = {
    type: "triage",
    group: prepared.candidate.group.id,
    promptVersion: prepared.promptVersion,
    ledgerDigest: prepared.ledgerDigest,
    model: prepared.model,
    outcome: applied.outcome,
    extensions: prepared.extensions,
    trace: workspace.trace,
  };

  if (state.verdict !== undefined) {
    draft.verdict = cleanVerdict(state.verdict);
  }

  if (applied.pr !== undefined) {
    draft.pr = applied.pr;
  }

  if (state.usage !== undefined) {
    draft.usage = state.usage;
  }

  return draft;
}

async function triageIn(
  options: TriageOptions,
  prepared: Prepared,
  workspace: Workspace,
  template: string,
  stop: AbortSignal,
): Promise<Triage> {
  const { events } = await readLedger(options.ledger);
  const bundle: EvidenceBundle = await gatherEvidence({
    events,
    ledgerDigest: prepared.ledgerDigest,
    group: prepared.candidate.group,
    agentDir: options.agentDir,
    repo: workspace.worktree,
  });
  const prompt = renderPrompt(template, bundle);
  const head = await git(workspace.worktree, ["rev-parse", "HEAD"]);
  const base = head.trim();
  await writeFile(join(workspace.trace, "prompt.md"), prompt, { mode: 0o600 });
  await writeFile(
    join(workspace.trace, "run.json"),
    `${JSON.stringify({ ...prepared, ...workspace, base, candidate: prepared.candidate.why }, null, 2)}\n`,
    { mode: 0o600 },
  );
  options.out(`Prompt: ${join(workspace.trace, "prompt.md")}\n`);

  const state = await runModel(options, prepared, workspace, prompt, stop);
  checkStopped(stop);
  const applied = await applyVerdict(options, prepared, workspace, state.verdict, stop);
  const row = await appendEvent(options.ledger, triageDraft(prepared, workspace, state, applied));

  if (row.type !== "triage") {
    throw new Error("The ledger kept a triage row as another type.");
  }

  return row;
}

async function select(options: TriageOptions): Promise<Selection | undefined> {
  const bytes = await readText(options.ledger);
  const { events } = await readLedger(options.ledger);
  const candidate = selectCandidate(events, options.group);

  return candidate === undefined ? undefined : { candidate, ledgerDigest: digest(bytes) };
}

async function prepare(
  options: TriageOptions,
  workspace: Workspace,
  selection: Selection,
  template: string,
): Promise<Prepared> {
  const sources = await readSources(workspace.worktree, options.env);
  const model = await chooseModel(options, workspace, sources);

  return {
    ...selection,
    model,
    extensions: await extensionsFor(workspace, options.env, model, sources),
    promptVersion: promptVersion(template),
  };
}

async function triageLocked(
  options: TriageOptions,
  stop: AbortSignal,
): Promise<Triage | undefined> {
  await sweepKilledRuns(options.ledger, options.out);
  const selection = await select(options);

  if (selection === undefined) {
    options.out(
      options.group === undefined
        ? "No ready group without an active verdict.\n"
        : `Group ${options.group} isn't ready, or has an active verdict.\n`,
    );

    return undefined;
  }

  const { group, why } = selection.candidate;
  const workspace = await planWorkspace(options, group.id);
  options.out(`Trace: ${workspace.trace}\n`);

  try {
    checkStopped(stop);
    await openWorkspace(options, workspace);
    await installDependencies(workspace, options.env, stop);
    const template = await readFile(TEMPLATE, "utf8");
    const prepared = await prepare(options, workspace, selection, template);
    options.out(`Group: ${group.id} (${why}, ${group.owner}) with ${prepared.model}\n`);
    const row = await triageIn(options, prepared, workspace, template, stop);
    options.out(`Verdict: ${JSON.stringify(row.verdict ?? null)}\n`);
    options.out(`Triage ${row.group}: ${row.outcome}${row.pr === undefined ? "" : ` ${row.pr}`}\n`);

    return row;
  } finally {
    await closeWorkspace(options, workspace);
  }
}

export async function runTriage(options: TriageOptions): Promise<Triage | undefined> {
  const stop = new AbortController();
  const onTerm = (): void => {
    stop.abort();
  };
  process.once("SIGTERM", onTerm);

  try {
    return await withTriageLock(options.ledger, "run", options.out, async () =>
      triageLocked(options, stop.signal),
    );
  } finally {
    process.off("SIGTERM", onTerm);
  }
}
