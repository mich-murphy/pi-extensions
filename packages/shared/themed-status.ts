import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type ThemedStatusUi = Pick<ExtensionContext["ui"], "setStatus"> & {
  readonly theme?: unknown;
  readonly setWidget?: (
    key: string,
    content: () => {
      readonly render: () => Array<string>;
      readonly invalidate: () => void;
      readonly dispose: () => void;
    },
    options: { readonly placement: "belowEditor" },
  ) => void;
};

const painters = new WeakMap<object, Map<string, () => void>>();

export function setThemedStatus<U extends ThemedStatusUi>(
  ui: U,
  key: string,
  text: (theme: U["theme"]) => string | undefined,
): void {
  const watched = painters.get(ui) ?? new Map<string, () => void>();
  painters.set(ui, watched);
  const current = text(ui.theme);
  ui.setStatus(key, current);

  if (current === undefined && !watched.has(key)) {
    return;
  }

  const watching = watched.has(key);
  watched.set(key, () => {
    ui.setStatus(key, text(ui.theme));
  });

  if (!watching) {
    ui.setWidget?.(
      `${key}-theme`,
      () => ({
        render: () => [],
        invalidate: () => watched.get(key)?.(),
        dispose: () => {
          watched.delete(key);
        },
      }),
      { placement: "belowEditor" },
    );
  }
}
