import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { replaceControlCharacters } from "@earendil-works/pi-tui";

const TEXT_LIMIT = 1000;
const ELLIPSIS = "…";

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

export function finalRoutingError(problem: RoutingProblem): Error {
  const { virtualModel } = problem;
  const summary = shown(problem.summary);
  const detail = problem.detail === undefined ? undefined : shown(problem.detail);

  const hidden =
    "Test the rule to see its own error text, which Pi would mistake for a passing fault.";

  const wordings = [`Routing failed for ${virtualModel}:`, "Routing failed:"].flatMap((prefix) => [
    ...(detail === undefined ? [] : [`${prefix} ${summary} ${detail}`]),
    ...(detail === undefined ? [] : [`${prefix} ${summary} ${hidden}`]),
    `${prefix} ${summary}`,
  ]);

  return new Error(
    wordings.find((wording) => !piWouldActOn(wording)) ??
      "Routing failed. Test the routing rule to see why.",
  );
}
