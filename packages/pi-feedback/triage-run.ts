import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Result } from "effect";
import type { Types } from "effect";
import { errnoCode } from "../shared/errno.ts";
import { nodeEvenWhenPiIsBunCompiled } from "../shared/node-runtime.ts";
import { AGENT_DIR_VARIABLE } from "./agent-dir.ts";
import { appendEvent, cleanLedgerText, readLedgerSnapshot } from "./ledger.ts";
import type { EventDraft, LedgerEvent, Triage, TriageVerdict } from "./ledger.ts";
import { redact } from "./redact.ts";
import { digest, gatherEvidence, promptVersion, renderPrompt } from "./triage-evidence.ts";
import type { EvidenceBundle } from "./triage-evidence.ts";
import { run, TRIAGE_TIMEOUT } from "./triage-exec.ts";
import type { Ran, RunOptions } from "./triage-exec.ts";
import { isTriageBusy, withTriageLock } from "./triage-lock.ts";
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
  CLEANUP_RESERVE,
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
const PUBLISH_RESERVE = 4 * 60_000;
const CHECK_GATE_COMMANDS = String.raw`missing() { for cmd do command -v "$cmd" >/dev/null || printf "%s\n" "$cmd"; done; }
missing prek tlc
cd packages/pi-peers/gateway && missing cargo cargo-fmt cargo-clippy clippy-driver rustc rustdoc rustfmt`;
const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls", TRIAGE_TOOL];

export type TriageOptions = {
  readonly ledger: string;
  readonly agentDir: string;
  readonly repo: string;
  readonly group: string | undefined;
  readonly model: string | undefined;
  readonly dryRun: boolean;
  readonly workTimeoutMs?: number | undefined;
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
  readonly events: ReadonlyArray<LedgerEvent>;
};

type Prepared = {
  readonly candidate: Candidate;
  readonly ledgerDigest: string;
  readonly model: string;
  readonly extensions: ReadonlyArray<string>;
  readonly promptVersion: string;
};

type Budget = {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly stop: AbortSignal;
  readonly requireOwner: () => Promise<void>;
};

type CommitMessage = { readonly subject: string; readonly body: string };

type Applied = { readonly outcome: Triage["outcome"]; readonly pr?: string };

type StopSignal = "SIGTERM" | "SIGINT";

class TriageStopped extends Error {
  readonly _tag = "TriageStopped" as const;

  readonly signal: StopSignal;

  constructor(signal: StopSignal) {
    super(`Triage was stopped by ${signal}.`);
    this.signal = signal;
  }
}

class TriageFailed extends Error {
  readonly _tag = "TriageFailed" as const;
}

export function isTriageFailed(error: unknown): error is Error {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "TriageFailed"
  );
}

export function isTriageStopped(
  error: unknown,
): error is Error & { readonly signal: "SIGTERM" | "SIGINT" } {
  return (
    typeof error === "object" && error !== null && "_tag" in error && error._tag === "TriageStopped"
  );
}

function checkStopped(stop: AbortSignal): void {
  if (isTriageBusy(stop.reason)) {
    throw stop.reason;
  }

  if (stop.aborted) {
    throw new TriageStopped(stop.reason === "SIGINT" ? "SIGINT" : "SIGTERM");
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

function timedOut(phase: string): TriageFailed {
  return new TriageFailed(`Triage timed out during ${phase}.`);
}

async function phaseRun(
  budget: Budget,
  phase: string,
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions & { readonly log?: string; readonly capture?: (ran: Ran) => Promise<void> },
): Promise<Ran> {
  await budget.requireOwner();
  const timeout = Math.ceil(budget.deadline - performance.now());

  if (timeout <= 0) {
    throw timedOut(phase);
  }

  const signal =
    options.signal === undefined ? budget.signal : AbortSignal.any([options.signal, budget.signal]);
  const ran = await run(command, args, { ...options, timeout, signal }).catch((error: unknown) => ({
    code: 1,
    stdout: "",
    stderr: String(error),
    timedOut: false,
  }));

  if (options.log !== undefined) {
    const exit = ran.timedOut ? "timed out" : `exit ${ran.code}`;
    await writeFile(
      options.log,
      `$ ${command} ${args.join(" ")}\n${ran.stdout}${ran.stderr}\n${exit}\n`,
      { mode: 0o600 },
    );
  }

  await options.capture?.(ran);
  checkStopped(budget.signal);

  if (ran.timedOut) {
    throw timedOut(phase);
  }

  return ran;
}

async function workspaceGit(
  budget: Budget,
  phase: string,
  cwd: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const ran = await phaseRun(budget, phase, "git", args, { cwd, env });

  if (ran.code !== 0) {
    throw new TriageFailed(`git ${args.join(" ")} failed: ${ran.stderr.trim()}`);
  }

  return ran.stdout;
}

async function readSources(
  repo: string,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): Promise<ReadonlyArray<ExtensionSource>> {
  const listed = await workspaceGit(
    budget,
    "provider discovery",
    repo,
    ["ls-files", "--", "packages/pi-*/index.ts"],
    env,
  );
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

function sessionDir(workspace: Workspace): string {
  return join(workspace.trace, "session");
}

async function listModels(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  extensions: ReadonlyArray<string>,
  search: ReadonlyArray<string>,
  budget: Budget,
): Promise<string> {
  const listed = await phaseRun(
    budget,
    "model listing",
    nodeEvenWhenPiIsBunCompiled(),
    [
      piCli(workspace),
      "--session-dir",
      sessionDir(workspace),
      "--offline",
      "--no-extensions",
      ...extensions.flatMap((path) => ["-e", path]),
      "--list-models",
      ...search,
    ],
    {
      cwd: workspace.worktree,
      env,
      capture: async ({ stderr }) =>
        writeFile(join(workspace.trace, "model-listing.stderr.txt"), stderr, { mode: 0o600 }),
    },
  );

  if (listed.code !== 0) {
    throw new TriageFailed(
      `Pi model listing failed (exit ${listed.code}): ${listed.stderr.trim()}`,
    );
  }

  return listed.stdout;
}

async function chooseModel(
  options: TriageOptions,
  workspace: Workspace,
  sources: ReadonlyArray<ExtensionSource>,
  budget: Budget,
): Promise<string> {
  if (options.model !== undefined) {
    return options.model;
  }

  const extensions = Result.getOrElse(
    providerExtensions(DEFAULT_PROVIDER, sources, new Set([DEFAULT_PROVIDER])),
    () => [],
  );
  const listed = await listModels(workspace, options.env, extensions, [DEFAULT_SEARCH], budget);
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
  budget: Budget,
): Promise<ReadonlyArray<string>> {
  const provider = splitModel(model)?.provider;

  if (provider === undefined) {
    throw new TypeError(`--model must be provider/id, not ${model}.`);
  }

  let found = providerExtensions(provider, sources, new Set());

  if (Result.isFailure(found)) {
    const builtin = parseModelList(await listModels(workspace, env, [], [], budget));
    found = providerExtensions(provider, sources, new Set(builtin.map((known) => known.provider)));
  }

  if (Result.isFailure(found)) {
    throw new TypeError(found.failure);
  }

  return [...found.success, join(workspace.worktree, OWN_EXTENSION)];
}

async function requireCheckout(repo: string): Promise<void> {
  const found = await stat(join(repo, ".git")).then(
    () => true,
    (error: unknown) => {
      if (errnoCode(error) === "ENOENT") {
        return false;
      }

      throw error;
    },
  );

  if (!found) {
    throw new TriageFailed(
      `Triage needs a git checkout of pi-extensions, and ${repo} isn't one. From a checkout, run node --experimental-strip-types packages/pi-feedback/cli.ts triage.`,
    );
  }
}

async function planWorkspace(options: TriageOptions, group: string): Promise<Workspace> {
  const runId = randomUUID();
  const trace = resolve(dirname(options.ledger), "triage", runId);
  await mkdir(trace, { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(resolve(tmpdir(), TEMP_PREFIX));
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

async function openWorkspace(
  options: TriageOptions,
  workspace: Workspace,
  budget: Budget,
): Promise<void> {
  const fetched = await phaseRun(budget, "fetch", "git", ["fetch", "-q", "origin", "main"], {
    cwd: options.repo,
    env: { ...options.env, GIT_TERMINAL_PROMPT: "0" },
  });

  if (fetched.code !== 0) {
    options.out(`Could not fetch origin main, so the run uses the local ${BASE}.\n`);
  }

  await workspaceGit(
    budget,
    "worktree creation",
    options.repo,
    ["worktree", "add", "-q", "-b", workspace.branch, workspace.worktree, BASE],
    options.env,
  );
}

async function installDependencies(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): Promise<void> {
  const args = [
    "ci",
    "--include=dev",
    "--include=optional",
    "--include=peer",
    "--dry-run=false",
    "--package-lock-only=false",
    "--no-audit",
    "--no-fund",
  ];
  const log = join(workspace.trace, "install.log");
  const installed = await phaseRun(budget, "dependency install", "npm", args, {
    cwd: workspace.worktree,
    env,
    log,
  });

  if (installed.code !== 0) {
    throw new TriageFailed(`npm ci failed (exit ${installed.code}); see ${log}`);
  }

  const entry = piCli(workspace);
  const exists = await stat(entry).then(
    (info) => info.isFile(),
    () => false,
  );

  if (!exists) {
    throw new TriageFailed(`npm ci did not install ${entry}; see ${log}`);
  }
}

async function checkGateCommands(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  budget: Budget,
): Promise<boolean> {
  const result = await phaseRun(
    budget,
    "gate preflight",
    "npm",
    ["exec", "--call", CHECK_GATE_COMMANDS],
    { cwd: workspace.worktree, env },
  );
  const missing = result.stdout.trim();

  if (result.code === 0 && missing === "") {
    return true;
  }

  const error =
    missing === ""
      ? `Could not check gate commands: ${result.stderr.trim()}`
      : `Missing gate commands: ${missing.split("\n").join(", ")}. Run triage with the repository's development tools on PATH.`;
  await writeFile(join(workspace.trace, "gates.log"), `${error}\n`, { mode: 0o600 });

  return false;
}

async function closeWorkspace(
  options: TriageOptions,
  workspace: Workspace,
  budget: Budget,
): Promise<void> {
  const { failed } = await removeWorkspace(
    {
      repo: options.repo,
      worktree: workspace.worktree,
      branch: workspace.branch,
    },
    budget.deadline + PUBLISH_RESERVE + CLEANUP_RESERVE,
  );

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
    sessionDir(workspace),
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
  budget: Budget,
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
  await phaseRun(budget, "model", nodeEvenWhenPiIsBunCompiled(), args, {
    cwd: workspace.worktree,
    env: {
      ...options.env,
      [TRIAGE_ENV]: "1",
      [TRIAGE_OWNER_ENV]: prepared.candidate.group.owner,
    },
    signal: controller.signal,
    capture: async ({ stdout, stderr }) => {
      await Promise.all([
        writeFile(join(workspace.trace, "events.jsonl"), stdout, { mode: 0o600 }),
        writeFile(join(workspace.trace, "stderr.txt"), stderr, { mode: 0o600 }),
      ]);
    },
    onStdout: (chunk) => {
      const lines = `${pending}${chunk}`.split("\n");
      pending = lines.pop() ?? "";

      for (const line of lines) {
        fold(line);
      }
    },
  });
  fold(pending);
  const { verdict } = state;

  return { ...state, verdict: verdict === undefined ? undefined : mapVerdict(verdict, redact) };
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
  budget: Budget,
): Promise<boolean> {
  await workspaceGit(
    budget,
    "gates",
    workspace.worktree,
    ["add", "-A", "--", ".", ":(exclude)node_modules"],
    env,
  );
  const patch = await workspaceGit(
    budget,
    "gates",
    workspace.worktree,
    ["diff", "--cached", "HEAD"],
    env,
  );
  await writeFile(join(workspace.trace, "patch.diff"), patch, { mode: 0o600 });

  if (patch === "") {
    await writeFile(join(workspace.trace, "gates.log"), "The model changed no files.\n");

    return false;
  }

  if (!(await checkGateCommands(workspace, env, budget))) {
    return false;
  }

  const gate = await phaseRun(budget, "gates", "npm", ["run", "check"], {
    cwd: workspace.worktree,
    env,
    log: join(workspace.trace, "gates.log"),
  });

  return gate.code === 0;
}

async function openPullRequest(
  workspace: Workspace,
  env: NodeJS.ProcessEnv,
  message: CommitMessage,
  budget: Budget,
): Promise<string> {
  await workspaceGit(
    budget,
    "push",
    workspace.worktree,
    ["push", "-q", "origin", `HEAD:refs/heads/${workspace.branch}`],
    env,
  );
  const created = await phaseRun(
    budget,
    "PR creation",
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
    throw new TriageFailed(`gh pr create failed: ${created.stderr.trim()}`);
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
  budget: Budget,
): Promise<Applied> {
  if (verdict === undefined) {
    options.out(`No verdict could be decoded; see ${join(workspace.trace, "events.jsonl")}.\n`);

    return { outcome: "invalid-verdict" };
  }

  if (verdict.decision === "upstream") {
    await writeFile(join(workspace.trace, "upstream.md"), upstreamIssue(verdict), { mode: 0o600 });
  }

  if (verdict.decision !== "fix") {
    return { outcome: options.dryRun ? "dry-run" : "recorded" };
  }

  if (!(await runGates(workspace, options.env, budget))) {
    return { outcome: "gates-failed" };
  }

  const message = commitMessage(prepared.candidate.group, verdict, prepared, workspace.runId);
  await workspaceGit(
    budget,
    "commit",
    workspace.worktree,
    ["commit", "-q", "-m", message.subject, "-m", message.body],
    options.env,
  );

  if (options.dryRun) {
    return { outcome: "dry-run" };
  }

  return {
    outcome: "pr-opened",
    pr: await openPullRequest(workspace, options.env, message, {
      ...budget,
      deadline: budget.deadline + PUBLISH_RESERVE,
      signal: budget.stop,
    }),
  };
}

function mapVerdict(
  verdict: TriageVerdict,
  clean: (text: string) => string,
): TriageVerdict | undefined {
  const cleaned: unknown = JSON.parse(JSON.stringify(verdict), (_key, value: unknown) =>
    typeof value === "string" ? clean(value) : value,
  );

  return Result.getOrElse(decodeVerdict(cleaned), () => undefined);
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
    draft.verdict = mapVerdict(state.verdict, cleanLedgerText) ?? state.verdict;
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
  events: ReadonlyArray<LedgerEvent>,
  budget: Budget,
): Promise<Triage> {
  const bundle: EvidenceBundle = await gatherEvidence({
    events,
    ledgerDigest: prepared.ledgerDigest,
    group: prepared.candidate.group,
    agentDir: options.agentDir,
    repo: workspace.worktree,
    gitLog: async (args) =>
      phaseRun(budget, "evidence", "git", args, {
        cwd: workspace.worktree,
        env: options.env,
      }),
  });
  const prompt = renderPrompt(template, bundle);
  const head = await workspaceGit(
    budget,
    "evidence",
    workspace.worktree,
    ["rev-parse", "HEAD"],
    options.env,
  );
  const base = head.trim();
  await writeFile(join(workspace.trace, "prompt.md"), prompt, { mode: 0o600 });
  await writeFile(
    join(workspace.trace, "run.json"),
    `${JSON.stringify({ ...prepared, ...workspace, base, candidate: prepared.candidate.why }, null, 2)}\n`,
    { mode: 0o600 },
  );
  options.out(`Prompt: ${join(workspace.trace, "prompt.md")}\n`);

  const state = await runModel(options, prepared, workspace, prompt, budget);
  const applied = await applyVerdict(options, prepared, workspace, state.verdict, budget);
  try {
    await budget.requireOwner();
    const row = await appendEvent(options.ledger, triageDraft(prepared, workspace, state, applied));

    if (row.type !== "triage") {
      throw new Error("The ledger kept a triage row as another type.");
    }

    return row;
  } catch (error) {
    if (applied.pr !== undefined) {
      options.out(
        `PR creation returned ${applied.pr}; its ledger disposition was not confirmed.\n`,
      );
    }

    throw error;
  }
}

async function select(options: TriageOptions): Promise<Selection | undefined> {
  const {
    text,
    ledger: { events },
  } = await readLedgerSnapshot(options.ledger);
  const candidate = selectCandidate(events, options.group);

  return candidate === undefined ? undefined : { candidate, ledgerDigest: digest(text), events };
}

async function prepare(
  options: TriageOptions,
  workspace: Workspace,
  selection: Selection,
  template: string,
  budget: Budget,
): Promise<Prepared> {
  const sources = await readSources(workspace.worktree, options.env, budget);
  const model = await chooseModel(options, workspace, sources, budget);

  return {
    candidate: selection.candidate,
    ledgerDigest: selection.ledgerDigest,
    model,
    extensions: await extensionsFor(workspace, options.env, model, sources, budget),
    promptVersion: promptVersion(template),
  };
}

async function triageLocked(options: TriageOptions, budget: Budget): Promise<Triage | undefined> {
  await sweepKilledRuns(options.ledger, options.out, budget.requireOwner);
  checkStopped(budget.signal);
  const selection = await select(options);

  if (selection === undefined) {
    options.out(
      options.group === undefined
        ? "No ready group without an active verdict.\n"
        : `Group ${options.group} isn't ready, or has an active verdict.\n`,
    );

    return undefined;
  }

  await requireCheckout(options.repo);
  const { group, why } = selection.candidate;
  const workspace = await planWorkspace(options, group.id);
  options.out(`Trace: ${workspace.trace}\n`);

  try {
    await openWorkspace(options, workspace, budget);
    await installDependencies(workspace, options.env, budget);
    const template = await readFile(TEMPLATE, "utf8");
    const prepared = await prepare(options, workspace, selection, template, budget);
    options.out(`Group: ${group.id} (${why}, ${group.owner}) with ${prepared.model}\n`);
    const row = await triageIn(options, prepared, workspace, template, selection.events, budget);
    options.out(`Verdict: ${JSON.stringify(row.verdict ?? null)}\n`);
    options.out(`Triage ${row.group}: ${row.outcome}${row.pr === undefined ? "" : ` ${row.pr}`}\n`);

    return row;
  } finally {
    await closeWorkspace(options, workspace, budget);
  }
}

export async function runTriage(options: TriageOptions): Promise<Triage | undefined> {
  const workTimeoutMs = options.workTimeoutMs ?? TRIAGE_TIMEOUT - PUBLISH_RESERVE - CLEANUP_RESERVE;

  if (!Number.isFinite(workTimeoutMs) || workTimeoutMs <= 0) {
    throw new TriageFailed("workTimeoutMs must be positive and finite.");
  }

  const stop = new AbortController();
  const agentDir = resolve(options.agentDir);
  const resolved = {
    ...options,
    agentDir,
    env: { ...options.env, [AGENT_DIR_VARIABLE]: agentDir },
  };
  const deadline = performance.now() + workTimeoutMs;
  const onSignal = (signal: StopSignal): void => {
    stop.abort(signal);
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    const row = await withTriageLock(
      options.ledger,
      "run",
      options.out,
      async (requireOwner, lost) => {
        const signal = AbortSignal.any([stop.signal, lost]);

        return triageLocked(resolved, {
          deadline,
          signal,
          stop: stop.signal,
          requireOwner: async () => {
            try {
              await requireOwner();
            } finally {
              checkStopped(signal);
            }
          },
        });
      },
    );
    checkStopped(stop.signal);

    return row;
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }
}
