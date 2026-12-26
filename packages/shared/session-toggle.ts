import { onOffCommand } from "./on-off-command.ts";
import type { OnOffCommand, OnOffContext, OnOffOptions } from "./on-off-command.ts";
import { readSessionSetting, saveSessionSetting } from "./session-setting.ts";
import type { SettingHost, SettingSession } from "./session-setting.ts";

const UNSAVED_NOTE =
  " Saving it failed, so it lasts only until this session is reloaded or reopened.";

export type ToggleContext = OnOffContext & { readonly sessionManager: SettingSession };

export type SessionToggleOptions<C extends ToggleContext> = Pick<
  OnOffOptions<C>,
  "name" | "label" | "description" | "note"
> & {
  readonly changed: (enabled: boolean, ctx: C, previous: boolean) => void;
};

export type SessionToggle<C extends ToggleContext> = {
  readonly enabled: () => boolean;
  readonly restore: (session: SettingSession) => void;
  readonly command: OnOffCommand<C>;
};

export function sessionToggle<C extends ToggleContext>(
  pi: SettingHost,
  options: SessionToggleOptions<C>,
): SessionToggle<C> {
  const { name, label, description, note, changed } = options;
  const customType = `pi-${name}-toggle`;
  let enabled = true;
  let unsaved = false;

  return {
    enabled: () => enabled,
    restore: (session) => {
      enabled = readSessionSetting(session, customType) ?? true;
    },
    command: onOffCommand<C>({
      name,
      label,
      description,
      enabled: () => enabled,
      apply: (next, ctx) => {
        const previous = enabled;
        enabled = next;
        changed(next, ctx, previous);
        unsaved = saveSessionSetting(pi, customType, next, ctx.sessionManager) !== undefined;
      },
      note: (next) => `${note?.(next) ?? ""}${unsaved ? UNSAVED_NOTE : ""}`,
    }),
  };
}
