import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { RetrySettingsInput } from "../../retry";
import { registerRetry } from "../../retry";
import { assistantEntry, fakePi, userEntry } from "../fake-pi";
import type { TestUsageNotice } from "../fake-pi";

export function scenario(
  mode: Parameters<typeof fakePi>[0] = "tui",
  settings: RetrySettingsInput = {},
  random = 0,
  manager?: Parameters<typeof fakePi>[2],
) {
  const host = fakePi(mode, settings, manager);
  const submissions: Array<{ timers: number; widget: string | undefined }> = [];
  registerRetry(
    {
      ...host.pi,
      sendMessage: (message, options) => {
        submissions.push({ timers: host.timerCount(), widget: host.widgetText("retry") });
        host.pi.sendMessage(message, options);
      },
    },
    { ...host.deps, random: () => random, formatTime: (time) => `@${String(time)}` },
  );
  return {
    ...host,
    tick: (at: number) => {
      host.advanceTo(at, "scheduled");
    },
    submissions,
  };
}

export type Scenario = ReturnType<typeof scenario>;

export function closeTurn(
  host: Pick<ReturnType<typeof fakePi>, "startRun" | "publish" | "endTurn">,
  notice?: TestUsageNotice,
) {
  host.startRun();
  if (notice !== undefined) {
    host.publish("usage-limit", notice);
  }
  host.endTurn();
}

export function fail(
  host: Pick<ReturnType<typeof fakePi>, "startRun" | "publish" | "endTurn" | "settle">,
  notice?: TestUsageNotice,
  text = "Connection error.",
  provider = "claude",
) {
  closeTurn(host, notice);
  return host.settle("error", [userEntry("u1"), assistantEntry("a1", "error", text, provider)]);
}

export function pending(host: Scenario) {
  return [host.timerCount(), host.widgetText("retry")];
}

export function observation(host: Scenario) {
  return {
    timers: host.timerCount(),
    widget: host.widgetText("retry"),
    notifications: host.notifications,
    sent: host.sent,
    stderr: host.stderr,
    appended: host.appended,
  };
}

export function withWriteProbe(manager: SessionManager) {
  const h = fakePi("rpc", {}, manager);
  const writes: Array<{ customType: string; data: unknown; timers: number }> = [];
  let writable = true;
  registerRetry(
    {
      ...h.pi,
      appendEntry: (customType, data) => {
        writes.push({ customType, data, timers: h.timerCount() });
        if (!writable) {
          throw new Error("synthetic disk failure");
        }
        h.pi.appendEntry(customType, data);
      },
    },
    h.deps,
  );
  return {
    ...h,
    tick: (at: number) => {
      h.advanceTo(at, "scheduled");
    },
    submissions: [],
    writes,
    writable: (value: boolean) => {
      writable = value;
    },
  };
}
