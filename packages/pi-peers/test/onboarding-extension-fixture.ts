import type { ToolArguments } from "../adapter/tools.js";
import { freshId } from "../adapter/transport.js";
import communication from "../index.js";
import type { PeersContext } from "../index.js";
import { extensionFixture } from "./extension-fixture.js";
import { dialog, nativeUntil } from "./onboarding-fixtures.js";

export function extensionHost(testBackend?: Parameters<typeof communication>[1]) {
  const notifications: Array<string> = [];
  const entries: Array<string> = [];
  const reports: Array<unknown> = [];
  const answers: Array<string | undefined> = [];
  let idle = true;
  let beforeConsent: (() => Promise<void>) | undefined;
  const ui = dialog(answers);

  const context: PeersContext = {
    mode: "rpc",
    hasUI: true,
    signal: undefined,
    isIdle: () => idle,
    sessionManager: {
      getSessionId: () => sessionId,
      getCwd: () => "/work/repo",
      getSessionName: () => undefined,
      getHeader: () => null,
    },
    ui: {
      ...ui.ui,
      select: async (title, options) => {
        if (options.some((option) => /activate.*: Ready$/iu.test(option))) {
          const change = beforeConsent;
          beforeConsent = undefined;
          await change?.();
        }
        return ui.ui.select(title, options);
      },
      notify: (message: string) => {
        notifications.push(message);
      },
      setStatus: () => undefined,
    },
  };

  const sessionId = freshId();

  const fixture = extensionFixture({
    appendEntry: (type, data) => {
      entries.push(type);
      if (type === "peers-report") {
        reports.push(data);
      }
    },
  });

  communication(fixture.api, testBackend);

  return {
    commands: fixture.commands,
    beforeActivation: (change: () => Promise<void>) => {
      beforeConsent = change;
    },
    notifications,
    unusedAnswers: () => answers.length,
    entries,
    reports,
    setIdle: (value: boolean) => {
      idle = value;
    },
    event: async (type: "session_start" | "session_shutdown") =>
      fixture.event(type, { type }, context),
    command: async (args: string, next: Array<string | undefined> = []) => {
      answers.push(...next);
      const start = notifications.length;
      await fixture.command("peers", args, context);

      return notifications.slice(start);
    },
    tool: async (name: string, args: ToolArguments) => {
      const result = await fixture.tools.run(name, args);

      return result.details.value;
    },
  };
}

export function identity(messages: Array<string>) {
  const status = messages.find((message) => message.includes("Exact runtime:"));

  const groups = status?.match(
    /machine=(?<machineId>[^ ]+) session=(?<sessionId>[^ ]+) nonce=(?<runtimeNonce>[^\n]+)/u,
  )?.groups;

  if (
    groups?.machineId === undefined ||
    groups.sessionId === undefined ||
    groups.runtimeNonce === undefined
  ) {
    throw new Error("Exact runtime identity unavailable");
  }

  return {
    machineId: groups.machineId,
    sessionId: groups.sessionId,
    runtimeNonce: groups.runtimeNonce,
  };
}

export async function connected(host: ReturnType<typeof extensionHost>) {
  await nativeUntil(async () => {
    const messages = await host.command("status");

    return messages.some((message) => message.includes("Connected as"));
  });

  return identity(await host.command("status"));
}
