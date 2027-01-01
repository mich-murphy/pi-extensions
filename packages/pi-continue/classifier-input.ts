import type { BoundaryResult, SessionEntry } from "@earendil-works/pi-coding-agent";
import { redact } from "../shared/redact";

const URL_SECRET =
  /(?<label>[?&](?:code|user_code|token|state|sig|signature|key|secret|session|X-Amz-[A-Za-z-]+)=)[^&\s"')\]]+/giu;

const OAUTH_FIELD = /(?<label>\\?"(?:access|refresh)\\?"[ \t]*:[ \t]*\\?")[^"\\\s]{20,}/gu;

const API_KEY_HEADER = /(?<label>\bX-Api-Key:)[^\s"'\\]+/giu;

const DEVICE_CODE = /(?<![A-Za-z0-9-])(?=[0-9-]*[A-Z])[A-Z0-9]{4}-[A-Z0-9]{4}(?![A-Za-z0-9-])/gu;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gu;

const CONVERSATION_LIMIT = 28_000;
const RECENT_MESSAGES = 8;

type ConversationMessage = { readonly who: "user" | "agent"; readonly text: string };

type Call = {
  readonly index: number;
  readonly name: string;
  readonly args: string;
  readonly output: string;
  readonly isError: boolean;
};

export type ClassifierInput = {
  readonly transcript: string;
  readonly conversation: string;
  readonly final: string;
};

function clean(text: string): string {
  return redact(text)
    .replaceAll(URL_SECRET, "$<label><secret>")
    .replaceAll(OAUTH_FIELD, "$<label><secret>")
    .replaceAll(API_KEY_HEADER, "$<label><secret>")
    .replaceAll(DEVICE_CODE, "<device-code>")
    .replaceAll(EMAIL, "<email>");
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

function conversation(messages: ReadonlyArray<ConversationMessage>): string {
  let users = 0;
  const recentStart = messages.length - RECENT_MESSAGES;

  let shown = messages.map(({ who, text }, index) => {
    const recent = index >= recentStart;

    if (who === "agent") {
      const body = recent ? clip(text, 700, 1500) : clip(text, 150, 450);

      return { who, text: `### AGENT, earlier final message\n${body}` };
    }

    users += 1;
    const body = recent ? clip(text, 4000, 2000) : clip(text, 1200, 600);

    return { who, text: `### U${users} (USER)\n${body}` };
  });

  const left = { user: 0, agent: 0 };

  let size = shown.reduce((total, { text }) => total + text.length, 0);

  const keep = ({ who, text }: ConversationMessage, removable: boolean): boolean => {
    if (!removable || size <= CONVERSATION_LIMIT) {
      return true;
    }

    size -= text.length;
    left[who] += 1;
    return false;
  };

  if (size > CONVERSATION_LIMIT) {
    shown = shown.filter((row, index) => keep(row, index < recentStart && row.who === "agent"));
  }
  if (size > CONVERSATION_LIMIT) {
    shown = shown.filter((row, index) => keep(row, index !== 0));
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

      calls.push({
        index,
        name: block.name,
        args: JSON.stringify(block.arguments),
        output: textOf(result.content),
        isError: result.isError,
      });
    }
  }

  return { calls, unanswered };
}

function showCall(call: Call): string {
  const args = clip(clean(call.args), 300, 80);
  const output = clip(clean(call.output), 200, 500);

  return `- ${call.name} ${call.isError ? "-> ERROR" : ""}\n  args: ${args}\n  result: ${output}`;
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

export function openSubagents(entries: ReadonlyArray<SessionEntry>): number {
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

export function buildClassifierInput(
  branch: ReadonlyArray<SessionEntry>,
  drafts: NonNullable<BoundaryResult["entries"]> = [],
): ClassifierInput | undefined {
  const end = branch.findLastIndex((entry) => isStop(entry));
  const stop = branch[end];
  const edited = new Set(
    [...branch, ...drafts].flatMap((entry) =>
      entry.type === "context_edit" ? [entry.targetId] : [],
    ),
  );
  const entries = branch.slice(0, Math.max(end, 0)).filter(({ id }) => !edited.has(id));
  const request = entries.findLastIndex((entry) => isUser(entry));

  if (
    stop?.type !== "message" ||
    stop.message.role !== "assistant" ||
    request === -1 ||
    edited.has(stop.id)
  ) {
    return undefined;
  }

  const final = clean(textOf(stop.message.content));

  if (final.trim() === "") {
    return undefined;
  }

  const messages = entries.flatMap((entry): Array<ConversationMessage> => {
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
  const recent = (since.length === 0 ? calls : since).slice(-14);

  const facts = {
    calls_since_request: since.length,
    calls_since_last_stop: calls.filter(({ index }) => index > previousStop).length,
    calls_not_executed: unanswered.filter((index) => index > request).length,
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
  const talk = conversation(messages);
  const ending = `## FINAL MESSAGE (the turn ended here)\n${clip(final, 3500, 5500)}`;

  const transcript = [
    ...(compaction === undefined
      ? []
      : [
          `## Summary of older, compacted conversation (written by a model)\n${clip(clean(compaction.summary), 2000, 2000)}`,
        ]),
    talk,
    `## Run facts\n${JSON.stringify(facts)}`,
    `## Last ${recent.length} tool calls before the stop\n${recent.map((call) => showCall(call)).join("\n")}`,
    ending,
  ].join("\n\n");

  return { transcript, conversation: talk, final: ending };
}
