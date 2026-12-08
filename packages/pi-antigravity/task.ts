import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type {
  AgentApp,
  ClientContext,
  ContentBlock,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionUpdate,
  StopReason,
  Stream,
  ToolCall,
  ToolCallStatus,
  ToolCallUpdate,
} from "@agentclientprotocol/sdk";

const CLIENT_INFO = { name: "pi-antigravity", title: "Pi", version: "0.1.0" };

export type Step = { readonly title: string; readonly status: ToolCallStatus };

export type Progress = { readonly text: string; readonly steps: ReadonlyArray<Step> };

export type TaskOutcome = Progress & { readonly stopReason: StopReason };

export type ChoosePermission = (
  request: RequestPermissionRequest,
  signal: AbortSignal,
) => Promise<string | undefined>;

export type TaskOptions = {
  readonly cwd: string;
  readonly task: string;
  readonly signal: AbortSignal | undefined;
  readonly choosePermission: ChoosePermission;
  readonly onProgress: (progress: Progress) => void;
};

class Transcript {
  text = "";
  private readonly steps = new Map<string, Step>();

  record(update: SessionUpdate): boolean {
    if (update.sessionUpdate === "agent_message_chunk") {
      return this.addText(update.content);
    }

    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      this.track(update);
      return true;
    }

    return false;
  }

  private addText(content: ContentBlock): boolean {
    if (content.type !== "text") {
      return false;
    }

    this.text += content.text;
    return true;
  }

  private track(update: ToolCall | ToolCallUpdate): void {
    const step = this.steps.get(update.toolCallId);

    this.steps.set(update.toolCallId, {
      title: update.title ?? step?.title ?? update.toolCallId,
      status: update.status ?? step?.status ?? "pending",
    });
  }

  progress(): Progress {
    return { text: this.text, steps: [...this.steps.values()] };
  }
}

async function answerPermission(
  choose: ChoosePermission,
  request: RequestPermissionRequest,
  signals: ReadonlyArray<AbortSignal>,
): Promise<RequestPermissionResponse> {
  const optionId = await choose(request, AbortSignal.any([...signals]));

  return optionId === undefined
    ? { outcome: { outcome: "cancelled" } }
    : { outcome: { outcome: "selected", optionId } };
}

async function promptUntilStop(agent: ClientContext, options: TaskOptions): Promise<TaskOutcome> {
  const session = await agent.buildSession(options.cwd).start();
  const transcript = new Transcript();
  const cancel = () => {
    void agent.notify(methods.agent.session.cancel, { sessionId: session.sessionId });
  };

  options.signal?.addEventListener("abort", cancel, { once: true });

  try {
    void session.prompt(options.task);

    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- ACP delivers a turn's updates in order
      const message = await session.nextUpdate();

      if (message.kind === "stop") {
        return { ...transcript.progress(), stopReason: message.stopReason };
      }

      if (transcript.record(message.update)) {
        options.onProgress(transcript.progress());
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    session.dispose();
  }
}

export async function runTask(
  target: Stream | AgentApp,
  options: TaskOptions,
): Promise<TaskOutcome> {
  const signals = options.signal === undefined ? [] : [options.signal];
  const app = client({ name: CLIENT_INFO.name }).onRequest(
    methods.client.session.requestPermission,
    async ({ params, signal }) =>
      answerPermission(options.choosePermission, params, [signal, ...signals]),
  );

  return app.connectWith(target, async (agent) => {
    await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    });

    return promptUntilStop(agent, options);
  });
}
