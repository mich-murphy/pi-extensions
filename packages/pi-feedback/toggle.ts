import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { nextOnOff, onOffCompletions } from "../shared/on-off-command.ts";
import type { OnOffCommand } from "../shared/on-off-command.ts";
import { readSessionSetting, saveSessionSetting } from "../shared/session-setting.ts";
import type { SettingHost, SettingSession } from "../shared/session-setting.ts";

const FEEDBACK_TOGGLE_TYPE = "pi-feedback-toggle";

export type FeedbackExposure = "direct" | "hidden";

export type ToggleSessionContext = {
  readonly sessionManager: SettingSession;
};

export type FeedbackCommandContext = {
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
  readonly sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getHeader" | "getSessionId" | "getEntries"
  >;
  readonly model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id"> | undefined;
};

export type ToggleRegistration = {
  readonly on: (
    name: "session_start",
    handler: (event: SessionStartEvent, ctx: ToggleSessionContext) => void,
  ) => void;
  readonly registerCommand: (name: string, options: OnOffCommand<FeedbackCommandContext>) => void;
  readonly appendEntry: SettingHost["appendEntry"];
  readonly getActiveTools: () => Array<string>;
  readonly setActiveTools: (names: Array<string>) => void;
};

function notSaved(enabled: boolean, reason: string): string {
  return `Harness feedback is ${enabled ? "on" : "off"} for now, but the setting could not be saved: ${reason}. Reopening or reloading this session restores the last saved setting.`;
}

export function registerFeedbackToggle(
  pi: ToggleRegistration,
  options: {
    readonly tool: string;
    readonly active: () => boolean;
    readonly expose: (exposure: FeedbackExposure) => void;
    readonly note: () => string;
    readonly report: (reason: string, ctx: FeedbackCommandContext) => Promise<void>;
    readonly changed: (recording: boolean) => void;
  },
) {
  let setting: { readonly enabled: boolean } | undefined;

  const setRecording = (next: boolean) => {
    const previous = setting?.enabled ?? true;
    const change = { enabled: next };
    setting = change;
    if (next !== previous) {
      options.expose(next ? "direct" : "hidden");
    }
    return change;
  };

  const restore = (session: SettingSession) =>
    setRecording(readSessionSetting(session, FEEDBACK_TOGGLE_TYPE) ?? true);

  const enabled = (session: SettingSession): boolean => (setting ?? restore(session)).enabled;

  const applyToggle = (next: boolean, ctx: FeedbackCommandContext): void => {
    const change = setRecording(next);
    options.changed(next);

    if (next) {
      const active = pi.getActiveTools();
      if (!active.includes(options.tool)) {
        pi.setActiveTools([...active, options.tool]);
      }
    }

    const unsaved = saveSessionSetting(pi, FEEDBACK_TOGGLE_TYPE, next, ctx.sessionManager);

    if (setting !== change || !options.active()) {
      return;
    }
    if (unsaved === undefined) {
      ctx.ui.notify(
        `Harness feedback is ${next ? "on" : "off"} for this session.${options.note()}`,
        "info",
      );
    } else {
      ctx.ui.notify(notSaved(next, unsaved), "warning");
    }
  };

  pi.on("session_start", (_event, ctx) => {
    restore(ctx.sessionManager);
  });

  pi.registerCommand("feedback", {
    description: "Turn harness feedback on or off, or report a problem with /feedback <reason>",
    getArgumentCompletions: onOffCompletions,
    handler: async (args, ctx) => {
      if (!options.active()) {
        return;
      }
      const reason = args.trim();
      const next = nextOnOff(reason, () => enabled(ctx.sessionManager));

      if (next === undefined) {
        await options.report(reason, ctx);

        return;
      }

      applyToggle(next, ctx);
    },
  });

  return { enabled };
}
