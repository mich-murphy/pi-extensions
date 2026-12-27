import type {
  ExtensionUIContext,
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { OnOffCommand, OnOffContext } from "../shared/on-off-command";
import type { SettingHost, SettingSession } from "../shared/session-setting";
import { sessionToggle } from "../shared/session-toggle";
import { createHostAdapter } from "./host";

const WIDGET = "scrollback";

export type ScrollRegistration = {
  on: (
    event: "session_start" | "session_shutdown",
    handler: (
      event: SessionStartEvent | SessionShutdownEvent,
      ctx: {
        mode: string;
        sessionManager: SettingSession;
        ui: {
          theme: ExtensionUIContext["theme"];
          setWidget: (key: string, content: Parameters<ExtensionUIContext["setWidget"]>[1]) => void;
        };
      },
    ) => void,
  ) => void;
  registerCommand: (name: string, options: OnOffCommand<ScrollCommandContext>) => void;
  appendEntry: SettingHost["appendEntry"];
};

export type ScrollContext = Parameters<Parameters<ScrollRegistration["on"]>[1]>[1];

export type ScrollCommandContext = ScrollContext & OnOffContext;

export default function scrollback(pi: ScrollRegistration): void {
  let cleanup: (() => void) | undefined;

  const dispose = (): void => {
    cleanup?.();
  };

  const install = (ctx: ScrollContext): void => {
    if (ctx.mode !== "tui") {
      return;
    }

    ctx.ui.setWidget(WIDGET, (tui) => {
      const adapter = createHostAdapter(tui, (text) =>
        ctx.ui.theme.bg("userMessageBg", ctx.ui.theme.fg("muted", text)),
      );

      const remove = (): void => {
        if (cleanup === remove) {
          cleanup = undefined;
        }

        adapter.dispose();
      };

      cleanup = remove;

      return { ...adapter, dispose: remove };
    });
  };

  const toggle = sessionToggle<ScrollCommandContext>(pi, {
    name: "scrollback",
    label: "Scrollback",
    description: "Turn the scrollback prompt row on or off for this session",
    changed: (enabled, ctx) => {
      const installed = cleanup !== undefined;

      if (enabled === installed) {
        return;
      }

      dispose();

      if (enabled) {
        install(ctx);
      } else {
        ctx.ui.setWidget(WIDGET, undefined);
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    dispose();

    if (toggle.enabled(ctx.sessionManager)) {
      install(ctx);
    }
  });
  pi.on("session_shutdown", dispose);

  pi.registerCommand("scrollback", toggle.command);
}
