import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import { Schema } from "effect";
import { Type } from "typebox";
import { RETRY_WAIT_CHANNEL, RETRY_WAIT_NOTICE } from "../shared/retry-wait.ts";
import type { RUN_RECORD, ModelChoice, ReplySchema, RunInput, RunOutcome } from "./contract.ts";
import {
  CHILD_ACTIONS,
  CHILD_BOOTSTRAP,
  CHILD_BATCH,
  CHILD_MODEL,
  CHILD_MESSAGE,
  CHILD_REQUEST,
  CHILD_RESPONSE,
  CHILD_RPC,
  CODEMODE_TOOL,
  REPLY_TOOL,
  RUN_ENTRY,
  STRICT,
  SUBAGENTS_NAMESPACE,
  TEXT,
  TOOL_ANSWERS,
  TOOL_ARGS,
  TOOL_NAMES,
  messageText,
} from "./contract.ts";
import { toolSchema } from "./tool-schema.ts";

const bootstrap = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_BOOTSTRAP));
const decodeRequest = Schema.decodeUnknownSync(CHILD_REQUEST);
const decodeResponse = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_RESPONSE));
const decodeReply = Schema.decodeUnknownSync(Schema.JsonObject);
const decodeRetryWait = Schema.decodeUnknownOption(RETRY_WAIT_NOTICE);

const assistantText = (message: AssistantMessage) =>
  message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

function outcomeOf(message: AssistantMessage | undefined): RunOutcome {
  if (message?.stopReason === "error") {
    return { state: "failed", text: TEXT.failed("child Pi request failed", message.errorMessage) };
  }
  if (message?.stopReason === "aborted") {
    return { state: "stopped", text: TEXT.providerAborted, cause: "provider" };
  }
  const text = message === undefined ? "" : assistantText(message);
  return { state: "answered", text: text.trim() === "" ? TEXT.noClosingMessage : text };
}

const draft = ({ id, text }: RunInput) => ({
  customType: CHILD_RPC.messageCommand,
  content: text,
  display: true,
  details: { id },
});

function registerRun(pi: ExtensionAPI, config: typeof CHILD_BOOTSTRAP.Type) {
  const held: Array<RunInput> = [];
  let initial: ReadonlyArray<RunInput> | undefined;
  let requested = false;
  let answer: AssistantMessage | undefined;
  let reply: { value: Schema.Json } | undefined;
  let failure: string | undefined;
  let asked = !config.askReply;
  let waiting = false;
  let settled: { aborted: boolean; ctx: ExtensionContext; retried: boolean } | undefined;
  let ended = false;
  const record = (state: "answered" | "ended", outcome: RunOutcome) =>
    ({ run: config.run, state, outcome }) satisfies typeof RUN_RECORD.Type;

  function final(aborted: boolean): RunOutcome {
    if (reply !== undefined) {
      const { text } = outcomeOf(answer?.stopReason === "aborted" ? undefined : answer);
      return { state: "answered", text, reply: reply.value };
    }
    if (failure !== undefined) {
      return { state: "failed", text: failure };
    }
    return aborted ? { state: "stopped", text: TEXT.userStopped } : outcomeOf(answer);
  }

  function end({ aborted, ctx }: NonNullable<typeof settled>) {
    ended = true;
    try {
      pi.appendEntry(RUN_ENTRY, record("ended", final(aborted)));
    } finally {
      ctx.ui.setStatus(CHILD_RPC.ended, config.run);
    }
  }

  function advance() {
    if (settled === undefined || ended) {
      return;
    }
    if (!settled.ctx.isIdle()) {
      setTimeout(advance, 100);
    } else if (waiting) {
      const next = held.shift();
      if (next !== undefined) {
        pi.sendMessage(draft(next), { triggerTurn: true });
      }
    } else {
      end(settled);
    }
  }

  const take = (event: { entries: Array<SessionBoundaryDraft> }) => ({
    entries: [
      ...event.entries,
      ...held.splice(0).map((item) => ({ type: "custom_message" as const, ...draft(item) })),
    ],
    continue: true,
  });

  const decodeBatch = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_BATCH));
  pi.registerCommand(CHILD_RPC.batchCommand, {
    description: "Prepare the initial subagent task and inbox",
    async handler(raw, ctx) {
      const { id, value } = decodeBatch(raw, STRICT);
      const status = `${CHILD_RPC.batchCommand}:${id}`;
      if (requested || new Set(value.map((message) => message.id)).size !== value.length) {
        ctx.ui.setStatus(status, "refused");
        return;
      }
      try {
        pi.appendEntry(RUN_ENTRY, {
          run: config.run,
          state: "started",
        } satisfies typeof RUN_RECORD.Type);
      } catch (error) {
        ctx.ui.setStatus(status, "write-failed");
        throw error;
      }
      requested = true;
      initial = value;
      ctx.ui.setStatus(status, "ready");
    },
  });
  pi.on("input", () => (requested ? undefined : { action: "handled" }));
  pi.on("before_agent_start", () => {
    const messages = initial ?? [];
    initial = undefined;
    for (const message of messages) {
      pi.sendMessage(draft(message), { deliverAs: "nextTurn" });
    }
  });
  pi.on("agent_start", () => {
    waiting = false;
    settled = undefined;
  });
  pi.on("message_end", ({ message }) => {
    if (message.role === "assistant" && reply === undefined) {
      answer = message;
    }
  });
  pi.on("turn_end", (event, ctx) => {
    if (reply !== undefined) {
      ctx.abort();
      return undefined;
    }
    return event.outcome === "completed" && ctx.signal?.aborted !== true && held.length > 0
      ? take(event)
      : undefined;
  });
  pi.on("agent_before_settle", (event) => {
    if (event.outcome !== "completed" || reply !== undefined) {
      return undefined;
    }
    if (held.length > 0) {
      return take(event);
    }
    if (asked) {
      return undefined;
    }
    asked = true;
    const from = { kind: "main", conversation: config.parentSession } as const;
    return {
      entries: [
        ...event.entries,
        {
          type: "custom" as const,
          customType: RUN_ENTRY,
          data: record("answered", outcomeOf(answer)),
        },
        {
          type: "custom_message" as const,
          customType: CHILD_RPC.messageCommand,
          content: messageText(from, TEXT.askReply),
          display: true,
        },
      ],
      continue: true,
    };
  });
  pi.on("agent_settled", ({ aborted }, ctx) => {
    settled = { aborted, ctx, retried: waiting };
    if (aborted) {
      waiting = false;
    }
    setImmediate(advance);
  });
  pi.events.on(RETRY_WAIT_CHANNEL, (data) => {
    const notice = decodeRetryWait(data);
    if (notice._tag === "Some") {
      waiting = notice.value.waiting;
      setImmediate(advance);
    }
  });

  pi.on("session_shutdown", () => {
    if (settled !== undefined && !settled.retried && !waiting && !ended) {
      end(settled);
    }
    ended = true;
  });

  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_MESSAGE));
  pi.registerCommand(CHILD_RPC.messageCommand, {
    description: "Deliver an agent message to this subagent",
    async handler(raw) {
      held.push(decode(raw, STRICT));
      advance();
    },
  });

  return {
    fail(text: string, ctx: ExtensionContext) {
      failure = text;
      ctx.abort();
    },
    registerReply(schema: ReplySchema) {
      pi.registerTool({
        name: REPLY_TOOL,
        label: REPLY_TOOL,
        description: TEXT.replyDescription,
        parameters: Type.Unsafe(schema),
        async execute(_id, args) {
          if (reply !== undefined) {
            throw new Error(TEXT.replied);
          }
          reply = { value: decodeReply(args) };
          return { content: [{ type: "text", text: TEXT.replied }], details: {} };
        },
      });
    },
  };
}

function registerMessaging(pi: ExtensionAPI, allowed: ReadonlySet<string>) {
  for (const action of CHILD_ACTIONS) {
    const name = TOOL_NAMES[action];
    if (!allowed.has(name)) {
      continue;
    }
    const descriptions = {
      send: "Send a message to main or a sibling subagent.",
      answer: "Check a subagent's state and latest answer without waiting.",
      list: "List subagents and their states.",
    };
    pi.registerTool({
      name,
      label: action,
      description: descriptions[action],
      namespace: { name: SUBAGENTS_NAMESPACE, description: "Message and list subagents." },
      exposure: "codemode",
      parameters: toolSchema(TOOL_ARGS[action]),
      outputSchema: toolSchema(TOOL_ANSWERS[action]),
      async execute(_id, args, signal, _update, ctx) {
        const request = decodeRequest({ action, args }, STRICT);
        const value = await ctx.ui.input(CHILD_RPC.title, JSON.stringify(request), {
          ...(signal === undefined ? null : { signal }),
        });
        if (value === undefined) {
          throw new Error(TEXT.invalidChildRequest);
        }
        const response = decodeResponse(value, STRICT);
        if ("error" in response) {
          throw new Error(response.error);
        }
        if (response.action !== action) {
          throw new Error(TEXT.invalidChildRequest);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(response.answer) }],
          structuredContent: response.answer,
          details: {},
        };
      },
    });
  }
}

function registerModelUpdates(
  pi: ExtensionAPI,
  fail: (text: string, ctx: ExtensionContext) => void,
) {
  const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CHILD_MODEL));
  let desired: ModelChoice | undefined;
  pi.registerCommand(CHILD_RPC.modelCommand, {
    description: "Stage a subagent model update at a turn boundary",
    async handler(raw, ctx) {
      const { id, value: next } = decode(raw, STRICT);
      const found = ctx.modelRegistry.find(next.provider, next.model);
      const known = found !== undefined;
      ctx.ui.setStatus(`${CHILD_RPC.modelCommand}:${id}`, known ? "staged" : "unavailable");
      if (known) {
        desired = next;
      }
    },
  });
  async function apply(ctx: ExtensionContext) {
    const choice = desired;
    if (choice === undefined) {
      return;
    }
    desired = undefined;
    const model = ctx.modelRegistry.find(choice.provider, choice.model);
    if (model === undefined || !(await pi.setModel(model))) {
      fail(TEXT.modelStopped(choice), ctx);
      return;
    }
    pi.setThinkingLevel(choice.thinking);
    if (pi.getThinkingLevel() !== choice.thinking) {
      fail(TEXT.failed(TEXT.thinkingNotApplied(choice, pi.getThinkingLevel())), ctx);
    }
  }
  pi.on("turn_end", async (_event, ctx) => {
    await apply(ctx);
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    await apply(ctx);
  });
}

export function childExtension(pi: ExtensionAPI) {
  const raw = process.env[CHILD_RPC.bootstrapEnv];
  if (raw === undefined) {
    return;
  }
  const config = bootstrap(raw, STRICT);
  const allowed = new Set(config.allowedCallableTools);
  pi.on("session_start", () => {
    delete process.env.PI_SUBAGENTS_BOOTSTRAP;
  });
  registerMessaging(pi, allowed);
  const run = registerRun(pi, config);
  registerModelUpdates(pi, (text, ctx) => {
    run.fail(text, ctx);
  });

  if (config.replySchema !== undefined) {
    allowed.add(REPLY_TOOL);
    run.registerReply(config.replySchema);
  }

  pi.on("before_agent_start", (event) => {
    const scriptOnly = new Set(
      pi
        .getAllTools()
        .filter(({ exposure }) => exposure === "codemode" || exposure === "deferred")
        .map(({ name }) => name),
    );
    pi.setActiveTools(pi.getActiveTools().filter((name) => !scriptOnly.has(name)));
    event.systemPromptOptions.sections["subagent-messages"] = TEXT.senderInstructions;
  });
  pi.on("tool_call", ({ toolName }) => {
    if (toolName !== CODEMODE_TOOL && !allowed.has(toolName)) {
      return { block: true, reason: `Tool ${toolName} isn't available to this subagent.` };
    }
    return undefined;
  });
}
