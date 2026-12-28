import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { redact } from "../shared/redact";

const CHECK =
  /\b(?:npm (?:run |t\b|test)|vitest|jest|pytest|cargo (?:test|check|clippy|nextest)|bun (?:run )?test|tsc\b|oxlint|eslint|ruff|mypy|go test|nix (?:flake check|build)|playwright|gh (?:run watch|run view|pr checks|pr view)|kubectl (?:get|rollout)|flux get|curl |terraform plan|systemctl status|git (?:status|merge-base|ls-remote))/iu;

const PASSED =
  /\b(?:\d+ passed|all (?:checks|tests) passed|tests? passed|0 failed|0 errors|success(?:ful(?:ly)?)?\b|ok\b|"?conclusion"?: ?"?success|merged)/iu;

const FAILED =
  /\b(?:[1-9]\d* failed|failures?: [1-9]|exited with code [1-9]|error:|FAIL\b|conclusion"?: ?"?failure|timed out)/iu;

const MODEL_NAME =
  /(?:claude[- ]?)?(?:opus|sonnet|fable|haiku)[- ]?\d+(?:[.-]\d+)?|claude-(?:\d+(?:\.\d+)?-)?(?:opus|sonnet|fable|haiku)|gpt-?\d+(?:\.\d+)?(?:-(?:astra|sol|luna|terra))?|\bastra(?: \d+(?:\.\d+)?)?\b/giu;

const URL_SECRET =
  /(?<label>[?&](?:code|user_code|token|state|sig|signature|key|secret|session|X-Amz-[A-Za-z-]+)=)[^&\s"')\]]+/giu;

const DEVICE_CODE = /(?<![A-Za-z0-9-])(?=[0-9-]*[A-Z])[A-Z0-9]{4}-[A-Z0-9]{4}(?![A-Za-z0-9-])/gu;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu;

const ANNOTATION = /^## Annotation \d+[^\n]*$/gmu;
const ANNOTATED = /^\s*(?<kind>Comment on|Looks good): "(?<paste>.*?)"[ \t]*(?=\n\s*>|\s*$)/su;

const CONVERSATION_LIMIT = 28_000;
const RECENT_TURNS = 8;

type Turn = { readonly who: "user" | "agent"; readonly text: string };

type Call = {
  readonly index: number;
  readonly name: string;
  readonly args: string;
  readonly output: string;
  readonly isError: boolean;
  readonly isCheck: boolean;
};

export type Packet = {
  readonly packet: string;
  readonly conversation: string;
  readonly final: string;
};

function clean(text: string): string {
  return redact(text)
    .replaceAll(URL_SECRET, "$<label><secret>")
    .replaceAll(DEVICE_CODE, "<device-code>")
    .replaceAll(EMAIL, "<email>");
}

function blind(text: string): string {
  return text.replaceAll(MODEL_NAME, "<model>");
}

export function clip(text: string, head: number, tail: number): string {
  const omitted = text.length - head - tail;

  return omitted <= 0
    ? text
    : `${text.slice(0, head)}\n[... ${omitted} characters omitted ...]\n${text.slice(-tail)}`;
}

function textOf(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  return typeof content === "string"
    ? content
    : content.flatMap(({ type, text }) => (type === "text" ? [text ?? ""] : [])).join("\n");
}

function isUser(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "user";
}

function isStop(entry: SessionEntry): boolean {
  return (
    entry.type === "message" &&
    entry.message.role === "assistant" &&
    entry.message.stopReason === "stop"
  );
}

function markQuotedAgentText(text: string, head: number, tail: number): string {
  const headings = [...text.matchAll(ANNOTATION)];

  if (headings.length === 0) {
    return text;
  }

  const sections = headings.map((heading, index) => {
    const body = text.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const match = ANNOTATED.exec(body);
    const paste = match?.groups?.paste ?? body.split("\n>")[0] ?? "";
    const rest = body.slice(match === null ? paste.length : match[0].length);
    const verdict =
      match?.groups?.kind === "Looks good"
        ? "The user marked this: Looks good"
        : "The user commented on this";

    return `${heading[0]}\n${verdict}\n<<PASTED ${clip(paste.trim(), head, tail)} PASTED>>${rest}`;
  });

  return [text.slice(0, headings[0]?.index), ...sections].join("\n");
}

function conversation(turns: ReadonlyArray<Turn>): string {
  let users = 0;

  const shown = turns.map(({ who, text }, index) => {
    const recent = index >= turns.length - RECENT_TURNS;

    if (who === "agent") {
      const body = recent ? clip(text, 700, 1500) : clip(text, 150, 450);

      return { who, text: `### AGENT, earlier final message\n${body}` };
    }

    users += 1;
    const marked = recent
      ? markQuotedAgentText(text, 600, 300)
      : markQuotedAgentText(text, 160, 80);
    const body = recent ? clip(marked, 4000, 2000) : clip(marked, 1200, 600);

    return { who, text: `### U${users} (USER)\n${body}` };
  });

  const left = { user: 0, agent: 0 };

  while (shown.reduce((size, turn) => size + turn.text.length, 0) > CONVERSATION_LIMIT) {
    const agent = shown.slice(0, -RECENT_TURNS).findIndex(({ who }) => who === "agent");
    const index = agent === -1 ? 1 : agent;

    if (index >= shown.length - 3) {
      break;
    }

    for (const { who } of shown.splice(index, 1)) {
      left[who] += 1;
    }
  }

  const note =
    left.user + left.agent === 0
      ? ""
      : `\n[${left.user} older user messages and ${left.agent} older agent messages left out for length]`;

  return `## Conversation so far (${users} user messages in total)${note}\n${shown.map(({ text }) => text).join("\n\n")}`;
}

function toolCalls(entries: ReadonlyArray<SessionEntry>): {
  readonly calls: ReadonlyArray<Call>;
  readonly unanswered: ReadonlyArray<number>;
} {
  const results = new Map(
    entries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult"
        ? [[entry.message.toolCallId, entry.message] as const]
        : [],
    ),
  );
  const calls: Array<Call> = [];
  const unanswered: Array<number> = [];

  for (const [index, entry] of entries.entries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }

    for (const block of entry.message.content) {
      if (block.type !== "toolCall") {
        continue;
      }

      const result = results.get(block.id);

      if (result === undefined) {
        unanswered.push(index);
        continue;
      }

      const args = JSON.stringify(block.arguments);
      calls.push({
        index,
        name: block.name,
        args,
        output: textOf(result.content),
        isError: result.isError,
        isCheck: ["bash", "codemode"].includes(block.name) && CHECK.test(args),
      });
    }
  }

  return { calls, unanswered };
}

function outcome({ isError, output }: Call): string {
  const failed = FAILED.test(output);

  if (isError || failed) {
    return !isError && PASSED.test(output) ? "mixed" : "fail";
  }

  return PASSED.test(output) ? "pass" : "unknown";
}

function showCall(call: Call): string {
  const args = clip(clean(call.args), 300, 80);
  const output = clip(clean(call.output), 200, 500);

  return `- ${call.name} -> ${outcome(call)}${call.isError ? " ERROR" : ""}\n  args: ${args}\n  result: ${output}`;
}

function backgroundAgentId(details: unknown): string | undefined {
  return typeof details === "object" &&
    details !== null &&
    "status" in details &&
    details.status === "background" &&
    "agentId" in details &&
    typeof details.agentId === "string"
    ? details.agentId
    : undefined;
}

function recordId(data: unknown): string | undefined {
  return typeof data === "object" && data !== null && "id" in data && typeof data.id === "string"
    ? data.id
    : undefined;
}

function openSubagents(entries: ReadonlyArray<SessionEntry>): number {
  const launched = new Set<string | undefined>();

  for (const entry of entries) {
    if (
      entry.type === "message" &&
      entry.message.role === "toolResult" &&
      entry.message.toolName === "subagent"
    ) {
      launched.add(backgroundAgentId(entry.message.details));
    } else if (entry.type === "custom" && entry.customType === "subagents:record") {
      launched.delete(recordId(entry.data));
    }
  }

  launched.delete(undefined);

  return launched.size;
}

export function buildPacket(branch: ReadonlyArray<SessionEntry>): Packet | undefined {
  const end = branch.findLastIndex((entry) => isStop(entry));
  const stop = branch[end];
  const entries = branch.slice(0, Math.max(end, 0));
  const request = entries.findLastIndex((entry) => isUser(entry));

  if (stop?.type !== "message" || stop.message.role !== "assistant" || request === -1) {
    return undefined;
  }

  const final = clean(textOf(stop.message.content));

  if (final.trim() === "") {
    return undefined;
  }

  const turns = entries.flatMap((entry): Array<Turn> => {
    if (entry.type !== "message" || !(isUser(entry) || isStop(entry))) {
      return [];
    }

    const { message } = entry;

    if (message.role !== "user" && message.role !== "assistant") {
      return [];
    }

    const text = clean(textOf(message.content)).trim();

    return text === "" ? [] : [{ who: message.role === "user" ? "user" : "agent", text }];
  });

  const { calls, unanswered } = toolCalls(entries);
  const previousStop = entries.findLastIndex((entry) => isStop(entry));
  const since = calls.filter(({ index }) => index > request);
  const checks = calls.filter(({ isCheck }) => isCheck);
  const lastCheck = checks.at(-1);
  const recent = (since.length === 0 ? calls : since).slice(-14);
  const earlierChecks = checks.filter((call) => !recent.includes(call)).slice(-5);
  const afterCheck = lastCheck === undefined ? calls : calls.slice(calls.indexOf(lastCheck) + 1);

  const facts = {
    calls_since_request: since.length,
    calls_since_last_stop: calls.filter(({ index }) => index > previousStop).length,
    calls_not_executed: unanswered.filter((index) => index > request).length,
    checks_since_request: checks.filter(({ index }) => index > request).length,
    last_check: lastCheck === undefined ? "none" : outcome(lastCheck),
    edits_after_last_check: afterCheck.filter(({ name }) => ["edit", "write"].includes(name))
      .length,
    last_call_error: calls.at(-1)?.isError ?? null,
    stops_since_request: entries.slice(request).filter((entry) => isStop(entry)).length,
    ends_with_question: /\?[\W_]*$/u.test(final.trim()),
    subagents_without_result: openSubagents(entries),
    notices_since_request: entries
      .slice(request)
      .flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []))
      .slice(-20),
  };

  const compaction = entries.findLast((entry) => entry.type === "compaction");
  const talk = blind(conversation(turns));
  const ending = blind(`## FINAL MESSAGE (the turn ended here)\n${clip(final, 3500, 5500)}`);

  const packet = [
    ...(compaction === undefined
      ? []
      : [
          blind(
            `## Summary of older, compacted conversation (written by a model)\n${clip(clean(compaction.summary), 2000, 2000)}`,
          ),
        ]),
    talk,
    `## Run facts\n${JSON.stringify(facts)}`,
    ...(earlierChecks.length === 0
      ? []
      : [blind(`## Earlier checks\n${earlierChecks.map((call) => showCall(call)).join("\n")}`)]),
    blind(
      `## Last ${recent.length} tool calls before the stop\n${recent.map((call) => showCall(call)).join("\n")}`,
    ),
    ending,
  ].join("\n\n");

  return { packet, conversation: talk, final: ending };
}
