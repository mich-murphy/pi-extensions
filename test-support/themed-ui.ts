import type { ThemedStatusUi } from "../packages/shared/themed-status.ts";

type Watcher = ReturnType<Parameters<NonNullable<ThemedStatusUi["setWidget"]>>[1]>;

export function themedUi() {
  let palette = "dark";
  const statuses = new Map<string, string | undefined>();
  const widgets = new Map<string, Watcher>();
  const placements: Array<string> = [];
  const ui = {
    theme: { fg: (tone: string, text: string) => `<${palette}:${tone}>${text}` },
    setStatus: (key: string, text: string | undefined) => {
      statuses.set(key, text);
    },
    setWidget: (
      key: string,
      content: () => Watcher,
      options: { readonly placement: "belowEditor" },
    ) => {
      widgets.set(key, content());
      placements.push(options.placement);
    },
  } satisfies ThemedStatusUi;

  return {
    ui,
    statuses,
    widgets,
    placements,
    switchTheme: (next: string) => {
      palette = next;
      for (const widget of widgets.values()) {
        widget.invalidate();
      }
    },
    clearWidgets: () => {
      for (const widget of widgets.values()) {
        widget.dispose();
      }
      widgets.clear();
    },
  };
}
