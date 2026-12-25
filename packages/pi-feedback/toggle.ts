import type { ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import type { OnOffCommand } from "../shared/on-off-command.ts";
import { readSessionSetting } from "../shared/session-setting.ts";
import type { SavedSetting, SettingSession } from "../shared/session-setting.ts";

const FEEDBACK_TOGGLE_TYPE = "pi-feedback-toggle";
const TRIAGE = "triage";
const RESERVED = ["on", "off", TRIAGE];

export type FeedbackExposure = "direct" | "hidden";

export type ToggleSessionContext = {
  readonly sessionManager: SettingSession;
};

export type FeedbackCommandContext = {
  readonly ui: Pick<ExtensionContext["ui"], "notify">;
  readonly sessionManager: Pick<ExtensionContext["sessionManager"], "getHeader" | "getSessionId">;
  readonly model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "id"> | undefined;
};

export type ToggleRegistration = {
  readonly on: (
    name: "session_start",
    handler: (event: SessionStartEvent, ctx: ToggleSessionContext) => void,
  ) => void;
  readonly registerCommand: (name: string, options: OnOffCommand<FeedbackCommandContext>) => void;
  readonly appendEntry: (customType: string, data: SavedSetting) => void;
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
    readonly triage: (ctx: FeedbackCommandContext) => Promise<void>;
    readonly changed: (recording: boolean) => void;
  },
) {
  let setting = { enabled: true };
  const enabled = (): boolean => setting.enabled;

  const setRecording = (next: boolean) => {
    const previous = setting;
    const change = { enabled: next };
    setting = change;
    if (next !== previous.enabled) {
      options.expose(next ? "direct" : "hidden");
    }
    return change;
  };

  const applyToggle = (next: boolean, ctx: FeedbackCommandContext): void => {
    const change = setRecording(next);
    options.changed(next);

    if (next) {
      const active = pi.getActiveTools();
      if (!active.includes(options.tool)) {
        pi.setActiveTools([...active, options.tool]);
      }
    }

    let unsaved: string | undefined;
    try {
      pi.appendEntry(FEEDBACK_TOGGLE_TYPE, {
        version: 1,
        enabled: next,
        sessionId: ctx.sessionManager.getSessionId(),
      });
    } catch (error) {
      unsaved = error instanceof Error ? error.message : String(error);
    }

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
    setRecording(readSessionSetting(ctx.sessionManager, FEEDBACK_TOGGLE_TYPE) ?? true);
  });

  pi.registerCommand("feedback", {
    description:
      "Turn harness feedback on or off, report a problem with /feedback <reason>, or /feedback triage",
    getArgumentCompletions: (prefix) =>
      RESERVED.flatMap((value) => (value.startsWith(prefix) ? [{ value, label: value }] : [])),
    handler: async (args, ctx) => {
      if (!options.active()) {
        return;
      }
      const reason = args.trim();

      if (reason === TRIAGE) {
        await options.triage(ctx);

        return;
      }

      if (reason !== "" && reason !== "on" && reason !== "off") {
        await options.report(reason, ctx);

        return;
      }

      const next = reason === "" ? !enabled() : reason === "on";
      applyToggle(next, ctx);
    },
  });

  return { enabled };
}
