import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  CustomMessageEntryDraft,
  ExecOptions,
  ExecResult,
  ExtensionContext,
  InputEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { onOffCommand } from "../shared/on-off-command";
import type { OnOffCommand } from "../shared/on-off-command";

export const CHECKS_MESSAGE_TYPE = "pi-checks";
const PREK_TIMEOUT_MS = 120_000;
export const MAX_OUTPUT_CHARS = 8000;

const CONFIG_FILES = ["prek.toml", ".pre-commit-config.yaml", ".pre-commit-config.yml"];
const GIT_TIMEOUT_MS = 10_000;

export type ChecksContext = Pick<ExtensionContext, "cwd" | "signal" | "isProjectTrusted">;

export type ChecksCommandContext = { readonly ui: Pick<ExtensionContext["ui"], "notify"> };

export type ChecksHandlers = {
  session_start: () => void;
  tool_result: (
    event: Pick<ToolResultEvent, "toolName" | "input" | "isError">,
    ctx: Pick<ExtensionContext, "cwd">,
  ) => void;
  input: (event: Pick<InputEvent, "source">) => void;
  agent_before_settle: (
    event: Pick<AgentBeforeSettleEvent, "outcome" | "entries">,
    ctx: ChecksContext,
  ) => Promise<BoundaryResult | undefined>;
};

export type ChecksRegistration = {
  readonly on: {
    (name: "session_start", handler: ChecksHandlers["session_start"]): void;
    (name: "tool_result", handler: ChecksHandlers["tool_result"]): void;
    (name: "input", handler: ChecksHandlers["input"]): void;
    (name: "agent_before_settle", handler: ChecksHandlers["agent_before_settle"]): void;
  };
  readonly registerCommand: (name: string, options: OnOffCommand<ChecksCommandContext>) => void;
  readonly exec: (
    command: string,
    args: Array<string>,
    options: ExecOptions,
  ) => Promise<ExecResult>;
};

function realFile(file: string): string {
  try {
    return join(realpathSync(dirname(file)), basename(file));
  } catch {
    return file;
  }
}

function insideRepo(root: string, files: ReadonlyArray<string>): Array<string> {
  return files.flatMap((file) => {
    const path = relative(root, realFile(file));

    return path === "" || path.startsWith("..") || isAbsolute(path) ? [] : [path];
  });
}

function clip(output: string): string {
  return output.length > MAX_OUTPUT_CHARS
    ? `${output.slice(0, MAX_OUTPUT_CHARS)}\n… (output truncated)`
    : output;
}

function execOptions(cwd: string, signal: AbortSignal | undefined, timeout: number): ExecOptions {
  return signal === undefined ? { cwd, timeout } : { cwd, signal, timeout };
}

function note(content: string): CustomMessageEntryDraft {
  return { type: "custom_message", customType: CHECKS_MESSAGE_TYPE, content, display: true };
}

type Outcome =
  | { readonly _tag: "passed" }
  | { readonly _tag: "fixed" }
  | { readonly _tag: "stopped" }
  | { readonly _tag: "broken"; readonly reason: string }
  | { readonly _tag: "failed"; readonly output: string };

async function repoPaths(
  pi: ChecksRegistration,
  ctx: ChecksContext,
  files: ReadonlyArray<string>,
): Promise<{ readonly root: string; readonly paths: Array<string> } | undefined> {
  const top = await pi.exec(
    "git",
    ["rev-parse", "--show-toplevel"],
    execOptions(ctx.cwd, ctx.signal, GIT_TIMEOUT_MS),
  );
  const root = top.stdout.trim();

  if (top.code !== 0 || !CONFIG_FILES.some((name) => existsSync(join(root, name)))) {
    return undefined;
  }

  const paths = insideRepo(root, files);

  return paths.length === 0 ? undefined : { root, paths };
}

async function runPrek(
  pi: ChecksRegistration,
  root: string,
  paths: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
): Promise<Outcome> {
  const prek = async () =>
    pi.exec(
      "prek",
      ["run", "-q", "--color", "never", "--stage", "pre-commit", "--files", ...paths],
      execOptions(root, signal, PREK_TIMEOUT_MS),
    );

  const first = await prek();

  if (first.code === 0) {
    return { _tag: "passed" };
  }

  if (first.killed) {
    return { _tag: "stopped" };
  }

  if (first.code !== 1 || first.stdout.trim() === "") {
    return {
      _tag: "broken",
      reason: (first.stderr.trim() || first.stdout.trim()).split("\n")[0] ?? "",
    };
  }

  const second = await prek();

  if (second.code === 0) {
    return { _tag: "fixed" };
  }

  return second.killed
    ? { _tag: "stopped" }
    : { _tag: "failed", output: clip(`${second.stdout}${second.stderr}`.trim()) };
}

function message(outcome: Outcome, paths: ReadonlyArray<string>): string | undefined {
  switch (outcome._tag) {
    case "passed": {
      return undefined;
    }
    case "fixed": {
      return `prek hooks fixed these files in place: ${paths.join(", ")}. Read a file again before editing it.`;
    }
    case "stopped": {
      return `prek stopped after ${PREK_TIMEOUT_MS / 1000} s without a result.`;
    }
    case "broken": {
      return `prek could not run the hooks: ${outcome.reason}`;
    }
    case "failed": {
      return `prek pre-commit hooks failed on files you changed:\n\n${outcome.output}\n\nFix the failures. Hooks may have changed some files in place, so read a file again before editing it.`;
    }
    default: {
      return undefined;
    }
  }
}

export function registerChecks(pi: ChecksRegistration): void {
  let enabled = true;
  let continued = false;
  const edited = new Set<string>();

  pi.on("session_start", () => {
    edited.clear();
    continued = false;
  });

  pi.on("tool_result", (event, ctx) => {
    const path = event.input.path;

    if (
      !event.isError &&
      (event.toolName === "edit" || event.toolName === "write") &&
      typeof path === "string"
    ) {
      edited.add(resolve(ctx.cwd, path));
    }
  });

  pi.on("input", (event) => {
    if (event.source !== "extension") {
      continued = false;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const files = [...edited];
    edited.clear();

    if (
      !enabled ||
      event.outcome !== "completed" ||
      files.length === 0 ||
      !ctx.isProjectTrusted()
    ) {
      return undefined;
    }

    const repo = await repoPaths(pi, ctx, files);

    if (repo === undefined) {
      return undefined;
    }

    const outcome = await runPrek(pi, repo.root, repo.paths, ctx.signal);
    const content = message(outcome, repo.paths);

    if (content === undefined || (outcome._tag === "stopped" && ctx.signal?.aborted === true)) {
      return undefined;
    }

    const result: BoundaryResult = { entries: [...event.entries, note(content)] };

    if (outcome._tag === "failed" && !continued) {
      continued = true;
      result.continue = true;
    }

    return result;
  });

  pi.registerCommand(
    "checks",
    onOffCommand<ChecksCommandContext>({
      name: "checks",
      label: "Checks",
      description: "Turn prek checks on files Pi edits on or off for this session",
      enabled: () => enabled,
      apply: (next) => {
        enabled = next;
        edited.clear();
      },
    }),
  );
}
