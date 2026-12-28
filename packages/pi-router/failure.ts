import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { RULE_CPU_MS, RULE_WALL_MS } from "./contract.ts";
import type { RewriteFailure } from "./rewrite.ts";

const TEXT_LIMIT = 1000;
const ELLIPSIS = "…";

export const REWRITE_INPUT_FAILED = "Unable to prepare the conversation for rewriting.";

const SAFE_RULE_MESSAGES = new Set([
  REWRITE_INPUT_FAILED,
  `The rule used more than ${RULE_CPU_MS} ms of CPU time.`,
  `The rule ran for longer than ${RULE_WALL_MS} ms.`,
  "The rule is waiting for a promise that never settles.",
]);

export type RoutingProblem = {
  readonly virtualModel: string;
  readonly summary: string;
  readonly detail?: string;
};

const NO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function shorten(text: string): string {
  return text.length <= TEXT_LIMIT
    ? text
    : `${text.slice(0, TEXT_LIMIT - ELLIPSIS.length)}${ELLIPSIS}`.toWellFormed();
}

function shown(text: string): string {
  return shorten(replaceControlCharacters(text));
}

function piWouldActOn(errorMessage: string): boolean {
  const failed: AssistantMessage = {
    role: "assistant",
    content: [],
    api: "pi-virtual",
    provider: "router",
    model: "router",
    usage: NO_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };

  return isRetryableAssistantError(failed) || isContextOverflow(failed);
}

function finalError(problem: RoutingProblem, kind: "Routing" | "Rewriting"): Error {
  const { virtualModel } = problem;
  const summary = shown(problem.summary);
  const detail = problem.detail === undefined ? undefined : shown(problem.detail);

  const hidden =
    "Test the rule to see its own error text, which Pi would mistake for a passing fault.";

  const wordings = [`${kind} failed for ${virtualModel}:`, `${kind} failed:`].flatMap((prefix) => [
    ...(detail === undefined ? [] : [`${prefix} ${summary} ${detail}`]),
    ...(detail === undefined ? [] : [`${prefix} ${summary} ${hidden}`]),
    `${prefix} ${summary}`,
  ]);

  return new Error(
    wordings.find((wording) => !piWouldActOn(wording)) ??
      `${kind} failed. Test the rule to see why.`,
  );
}

export function finalRoutingError(problem: RoutingProblem): Error {
  return finalError(problem, "Routing");
}

export function finalRewriteError(virtualModel: string, failure: RewriteFailure): Error {
  const { phase, rule_id, message } = failure;
  return finalError(
    {
      virtualModel,
      summary: `${rule_id === undefined ? "The rewrite rule" : `Rule ${rule_id}`} failed (${phase}).`,
      detail:
        (phase !== "execute" && phase !== "setup") || SAFE_RULE_MESSAGES.has(message)
          ? message
          : "Test the rule to see its error.",
    },
    "Rewriting",
  );
}
