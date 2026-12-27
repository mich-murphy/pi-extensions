import type { AutocompleteItem } from "@earendil-works/pi-tui";

export type OnOffContext = {
  readonly ui: { readonly notify: (message: string, type: "info" | "warning") => void };
};

export type OnOffOptions<C extends OnOffContext> = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly enabled: (ctx: C) => boolean;
  readonly apply: (
    enabled: boolean,
    ctx: C,
  ) => { readonly note: string; readonly level: "info" | "warning" };
};

export type OnOffCommand<C extends OnOffContext> = {
  readonly description: string;
  readonly getArgumentCompletions: (prefix: string) => Array<AutocompleteItem>;
  readonly handler: (args: string, ctx: C) => Promise<void>;
};

export function onOffCompletions(prefix: string): Array<AutocompleteItem> {
  return ["on", "off"].flatMap((value) =>
    value.startsWith(prefix) ? [{ value, label: value }] : [],
  );
}

export function nextOnOff(choice: string, current: () => boolean): boolean | undefined {
  if (choice === "") {
    return !current();
  }

  return choice === "on" || choice === "off" ? choice === "on" : undefined;
}

export function onOffCommand<C extends OnOffContext>(options: OnOffOptions<C>): OnOffCommand<C> {
  return {
    description: options.description,
    getArgumentCompletions: onOffCompletions,
    handler: async (args, ctx) => {
      const enabled = nextOnOff(args.trim(), () => options.enabled(ctx));

      if (enabled === undefined) {
        ctx.ui.notify(`Usage: /${options.name} [on|off]`, "warning");

        return;
      }

      const { note, level } = options.apply(enabled, ctx);
      ctx.ui.notify(
        `${options.label} is ${enabled ? "on" : "off"} for this session.${note}`,
        level,
      );
    },
  };
}
