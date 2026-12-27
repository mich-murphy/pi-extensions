import type {
  ClassifierApi,
  ClassifierContext,
  ClassifierModel,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { DECISION_TIMEOUT_MS } from "./contract.ts";
import type { Candidate, Decision, RuleMessage, RuleRequest, VirtualModel } from "./contract.ts";
import { shorten as shortenProblem } from "./failure.ts";

const RECENT_MESSAGES = 6;
const LATEST_USER_TEXT_LIMIT = 8000;
const OTHER_TEXT_LIMIT = 1000;
const TOOL_NAMES_LIMIT = 200;
const ELLIPSIS = "…";
const QUESTION = "route";

const INSTRUCTIONS =
  'What kind of work is the user asking for in `recentMessages`? If the latest user message only says to go on, such as "yes" or "continue", judge the work it resumes.';

export type DecisionRoutes = Extract<
  VirtualModel,
  { routing_rule_id: "classify_route" }
>["routing_rule_config"]["routes"];

type AvailableRoute = {
  readonly name: string;
  readonly criteria: string;
  readonly candidate: Candidate;
};

export type DecisionOptions = {
  readonly routes: DecisionRoutes;
  readonly request: RuleRequest;
  readonly fromExtensions: ReadonlySet<number>;
  readonly onFallback: (problem: string) => void;
  readonly candidates: ReadonlyArray<Candidate>;
  readonly classifier: ClassifierModel<ClassifierApi> | undefined;
  readonly classify: ModelRegistry["classify"];
  readonly signal?: AbortSignal | undefined;
};

export type ClassifyCall = {
  readonly classifier: ClassifierModel<ClassifierApi>;
  readonly classify: ModelRegistry["classify"];
  readonly context: ClassifierContext;
  readonly signal: AbortSignal | undefined;
};

function shorten(text: string, limit: number): string {
  if (text.length <= limit) {
    return text.toWellFormed();
  }

  const kept = limit - ELLIPSIS.length;
  const head = Math.ceil(kept / 2);

  return `${text.slice(0, head)}${ELLIPSIS}${text.slice(text.length - (kept - head))}`.toWellFormed();
}

function summarize(message: RuleMessage, role: RuleMessage["role"] | "extension", limit: number) {
  const blocks =
    typeof message.content === "string"
      ? [{ type: "text" as const, text: message.content }]
      : message.content;

  const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const images = blocks.filter((block) => block.type === "image").length;

  const toolNames =
    message.role === "toolResult"
      ? [message.toolName ?? ""]
      : blocks.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));

  return {
    role,
    text: shorten(text, limit),
    ...(images === 0 ? null : { images }),
    ...(toolNames.length === 0 ? null : { tools: shorten(toolNames.join(", "), TOOL_NAMES_LIMIT) }),
  };
}

function classifierState(
  request: RuleRequest,
  fromExtensions: ReadonlySet<number>,
): ClassifierContext["state"] {
  const recent = request.context.messages
    .map((message, index) => ({
      message,
      role: fromExtensions.has(index) ? ("extension" as const) : message.role,
    }))
    .slice(-RECENT_MESSAGES);
  const latestUser = recent.findLastIndex(({ role }) => role === "user");

  return {
    stats: {
      messageCount: request.messageCount,
      estimatedInputTokens: request.estimatedInputTokens,
      hasImages: request.hasImages,
      hasTools: request.hasTools,
      reasoningRequested: request.reasoningRequested,
    },
    recentMessages: recent.map(({ message, role }, index) =>
      summarize(message, role, index === latestUser ? LATEST_USER_TEXT_LIMIT : OTHER_TEXT_LIMIT),
    ),
  };
}

function unusedName(modelId: string, routes: ReadonlyArray<AvailableRoute>): string {
  const taken = new Set(routes.map(({ name }) => name));
  let name = modelId;

  for (let copy = 2; taken.has(name); copy += 1) {
    name = `${modelId} (${copy})`;
  }

  return name;
}

function availableRoutes(
  routes: DecisionRoutes,
  candidates: ReadonlyArray<Candidate>,
): ReadonlyArray<AvailableRoute> {
  const available: Array<AvailableRoute> = [];

  for (const { modelId, criteria } of routes) {
    const candidate = candidates.find(({ routeId }) => routeId === modelId);

    if (candidate !== undefined) {
      available.push({ name: unusedName(modelId, available), criteria, candidate });
    }
  }

  return available;
}

export async function classifyInTime(call: ClassifyCall): Promise<ClassifierResult | "timeout"> {
  call.signal?.throwIfAborted();

  const controller = new AbortController();
  const stopped = Promise.withResolvers<"timeout">();

  const timer = setTimeout(() => {
    stopped.resolve("timeout");
    controller.abort();
  }, DECISION_TIMEOUT_MS);

  const onAbort = () => {
    stopped.reject(new Error("The request was aborted"));
    controller.abort();
  };

  call.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    return await Promise.race([
      call.classify(call.classifier, call.context, { signal: controller.signal }),
      stopped.promise,
    ]);
  } finally {
    clearTimeout(timer);
    call.signal?.removeEventListener("abort", onAbort);
  }
}

function chosenRoute(
  result: ClassifierResult | "timeout",
  available: ReadonlyArray<AvailableRoute>,
  fallback: (problem: string) => Decision,
): Decision {
  if (result === "timeout") {
    return fallback(`The decision model took longer than ${DECISION_TIMEOUT_MS} ms`);
  }

  if (result.stopReason !== "stop") {
    return fallback(`The decision model failed: ${result.errorMessage ?? "no details"}`);
  }

  const answer = result.answers[QUESTION];
  const choice = answer?.type === "choice" ? answer.choice : undefined;
  const route = available.find(({ name }) => name === choice);

  return route === undefined
    ? fallback("The decision model returned an invalid answer")
    : {
        candidateId: route.candidate.id,
        reason: `The decision model chose ${route.candidate.routeId}`,
      };
}

export async function decideRoute(options: DecisionOptions): Promise<Decision> {
  const { classifier, classify, request, signal, onFallback } = options;
  signal?.throwIfAborted();

  const available = availableRoutes(options.routes, options.candidates);
  const [first] = available;

  if (first === undefined) {
    throw new Error("None of the models in this Decision rule are available");
  }

  if (available.every(({ candidate }) => candidate.id === first.candidate.id)) {
    return {
      candidateId: first.candidate.id,
      reason: `Every available route uses ${first.candidate.routeId}`,
    };
  }

  const fallback = (fullProblem: string): Decision => {
    const problem = shortenProblem(fullProblem);
    onFallback(problem);

    return {
      candidateId: first.candidate.id,
      reason: `${problem}; using the first available route`,
    };
  };

  if (classifier === undefined) {
    return fallback("The decision model is unavailable");
  }

  const context: ClassifierContext = {
    state: classifierState(request, options.fromExtensions),
    questions: {
      [QUESTION]: {
        type: "choice",
        instructions: INSTRUCTIONS,
        criteria: Object.fromEntries(available.map(({ name, criteria }) => [name, criteria])),
      },
    },
  };

  try {
    const result = await classifyInTime({ classifier, classify, context, signal });
    signal?.throwIfAborted();

    return chosenRoute(result, available, fallback);
  } catch (error) {
    signal?.throwIfAborted();

    return fallback(
      `The decision model failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
