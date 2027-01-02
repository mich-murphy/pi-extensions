import { appendFileSync } from "node:fs";
import { env } from "node:process";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerClaudeResume } from "../../../../packages/pi-claude/resume.ts";

async function untilAborted(signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 15_000);

    if (signal?.aborted === true) {
      resolve();
    }

    signal?.addEventListener("abort", () => {
      resolve();
    });
  });
}

function fixtureMessage(
  identity: Pick<Model<Api>, "api" | "provider" | "id">,
  at: number,
  text: string,
  failure: string | undefined,
): AssistantMessage {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    api: identity.api,
    provider: identity.provider,
    model: identity.id,
    timestamp: at,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: failure === undefined ? "stop" : "error",
  };

  if (failure !== undefined) {
    message.errorMessage =
      failure === "transient" || failure === "aborted"
        ? "Connection error."
        : "Synthetic terminal failure";
  }

  return message;
}

export default function synthetic(pi: ExtensionAPI): void {
  const resume = registerClaudeResume(pi);
  pi.registerCommand("claude", {
    description: "Control automatic continuation in the synthetic session",
    handler: async (args, ctx) => {
      const [command, value = ""] = args.split(" ");
      if (command === "resume" && (value === "" || value === "on" || value === "off")) {
        resume.command(value, ctx);
      }
    },
  });
  pi.registerCommand("fixture-work", {
    description: "Start synthetic extension work",
    handler: async () => {
      pi.sendMessage(
        { customType: "fixture-work", content: "extension work", display: true },
        { triggerTurn: true },
      );
    },
  });
  pi.registerCommand("fixture-user", {
    description: "Start synthetic extension user input",
    handler: async () => {
      pi.sendUserMessage("extension user work");
    },
  });
  let requests = 0;
  pi.registerProvider("resume-fixture", {
    api: "resume-fixture",
    baseUrl: "offline://fixture",
    apiKey: "synthetic-not-a-secret",
    models: [
      {
        id: "fixture",
        name: "Offline resume fixture",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 1024,
      },
    ],
    streamSimple: (model, context, options) => {
      const publishReset = resume.beginInvocation(model);
      const stream = createAssistantMessageEventStream();
      const index = ++requests;
      void (async () => {
        const scenario = env.RESUME_SCENARIO ?? "limit";
        const at = Date.now();
        let resetsAt = at + 2000;

        if (scenario === "past") {
          resetsAt = at - 121_000;
        }

        if (scenario === "far") {
          resetsAt = at + 86_460_000;
        }

        const payload = { index, at, resetsAt, scenario, messages: context.messages };
        await options?.onPayload?.(payload, model);
        const record = env.RESUME_RECORD;

        if (record === undefined || record === "") {
          throw new Error("RESUME_RECORD is required");
        }

        appendFileSync(record, `${JSON.stringify(payload)}\n`);
        const first = index === 1;
        const failed = first && scenario !== "plain" && scenario !== "success";
        const text = failed ? "FAILED_ATTEMPT_SENTINEL" : `FIXTURE_OK_${index}`;
        const message = fixtureMessage(model, at, text, failed ? scenario : undefined);
        if (first && !["error", "plain", "transient", "aborted", "missing"].includes(scenario)) {
          if (scenario === "nan") {
            resetsAt = Number.NaN;
          }
          if (scenario === "date") {
            resetsAt = 9e15;
          }
          publishReset(
            resetsAt,
            scenario === "mismatch" ? { ...message, provider: "unrelated-provider" } : message,
          );
        }
        stream.push({ type: "start", partial: { ...message, stopReason: "pending", content: [] } });

        if (failed && scenario === "aborted") {
          await untilAborted(options?.signal);
          stream.push({
            type: "error",
            reason: "aborted",
            error: { ...message, stopReason: "aborted" },
          });
        } else if (failed) {
          stream.push({ type: "error", reason: "error", error: message });
        } else {
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
          stream.push({ type: "done", reason: "stop", message });
        }

        stream.end();
      })();

      return stream;
    },
  });
}
