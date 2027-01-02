import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MenuModel } from "./model.ts";
import { PeersMenu } from "./tui.ts";

export type MenuContext = Pick<ExtensionContext, "mode" | "hasUI" | "signal"> & {
  readonly ui: Pick<ExtensionContext["ui"], "notify"> &
    Partial<Pick<ExtensionContext["ui"], "custom">>;
};

export type TuiContext = MenuContext & {
  readonly mode: "tui";
  readonly hasUI: true;
  readonly ui: Pick<ExtensionContext["ui"], "custom">;
};

export function hasTerminalMenu(ctx: MenuContext): ctx is TuiContext {
  return ctx.mode === "tui" && ctx.hasUI && ctx.ui.custom !== undefined;
}

export async function runMenu(ctx: TuiContext, model: MenuModel): Promise<void> {
  const abort = (): void => {
    model.close();
    model.refresh();
  };

  const signal = ctx.signal;
  if (signal?.aborted === true) {
    abort();

    return;
  }

  signal?.addEventListener("abort", abort, { once: true });

  try {
    const detached = Promise.withResolvers<undefined>();
    await Promise.race([
      ctx.ui.custom<undefined>(
        (tui, theme, keybindings, done) =>
          new PeersMenu(model, {
            tui,
            theme,
            keybindings,
            done: () => {
              done(undefined);
            },
            detached: () => {
              detached.resolve(undefined);
            },
          }),
        { blocked: { kind: "question", message: "Peers" } },
      ),
      detached.promise,
    ]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
