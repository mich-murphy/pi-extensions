import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { LedgerRead } from "./ledger.ts";
import { awaitsReview } from "./review.ts";

const KEY = "feedback";

export type FooterContext = {
  readonly hasUI: boolean;
  readonly ui: Pick<ExtensionContext["ui"], "setStatus"> & {
    readonly theme: Pick<Theme, "fg">;
  };
};

export type LedgerReader = (file: string) => Promise<LedgerRead>;

export function createFooter(ledger: string, read: LedgerReader) {
  let host: FooterContext["ui"] | undefined;
  let latest = 0;
  let unread: string | undefined;

  const show = (visible: boolean): void => {
    try {
      host?.setStatus(
        KEY,
        visible ? `${host.theme.fg("dim", "feedback ")}${host.theme.fg("accent", "●")}` : undefined,
      );
    } catch {
      host = undefined;
    }
  };

  const evaluate = async (): Promise<{ visible: boolean; failure: string | undefined }> => {
    try {
      const { events } = await read(ledger);

      return { visible: awaitsReview(events), failure: undefined };
    } catch (error) {
      return { visible: false, failure: error instanceof Error ? error.message : String(error) };
    }
  };

  return {
    attach: (ctx: FooterContext): void => {
      host = ctx.hasUI ? ctx.ui : undefined;
    },
    detach: (): void => {
      latest += 1;
      host = undefined;
    },
    refresh: async (recording: boolean, after?: Promise<void>): Promise<void> => {
      latest += 1;
      const evaluation = latest;

      if (host === undefined || !recording) {
        show(false);

        return;
      }

      await after;

      if (evaluation !== latest) {
        return;
      }

      const { visible, failure } = await evaluate();

      if (evaluation === latest) {
        unread = failure;
        show(visible);
      }
    },
    note: (): string =>
      unread === undefined ? "" : ` Reading it for the footer failed: ${unread}.`,
  };
}
