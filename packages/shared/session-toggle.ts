import { onOffCommand } from "./on-off-command.ts";
import type { OnOffCommand, OnOffContext, OnOffOptions } from "./on-off-command.ts";
import { readSessionSetting, saveSessionSetting } from "./session-setting.ts";
import type { SettingHost, SettingSession } from "./session-setting.ts";

const UNSAVED_NOTE =
  " Saving it failed, so it lasts only until this session is reloaded or reopened.";

export type ToggleContext = OnOffContext & { readonly sessionManager: SettingSession };

export type SessionToggleOptions<C extends ToggleContext> = Pick<
  OnOffOptions<C>,
  "name" | "label" | "description"
> & {
  readonly changed: (enabled: boolean, ctx: C, previous: boolean) => void;
  readonly note?: (enabled: boolean) => string;
};

export type SessionToggle<C extends ToggleContext> = {
  readonly enabled: (session: SettingSession) => boolean;
  readonly command: OnOffCommand<C>;
};

export function sessionToggle<C extends ToggleContext>(
  pi: SettingHost,
  options: SessionToggleOptions<C>,
): SessionToggle<C> {
  const { name, label, description, note, changed } = options;
  const customType = `pi-${name}-toggle`;
  let current: boolean | undefined;

  const enabled = (session: SettingSession): boolean => {
    current ??= readSessionSetting(session, customType) ?? true;

    return current;
  };

  return {
    enabled,
    command: onOffCommand<C>({
      name,
      label,
      description,
      enabled: (ctx) => enabled(ctx.sessionManager),
      apply: (next, ctx) => {
        const previous = enabled(ctx.sessionManager);
        current = next;
        changed(next, ctx, previous);
        const failure = saveSessionSetting(pi, customType, next, ctx.sessionManager);
        const text = note?.(next) ?? "";

        return failure === undefined
          ? { note: text, level: "info" }
          : { note: `${text}${UNSAVED_NOTE}`, level: "warning" };
      },
    }),
  };
}
