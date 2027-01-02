import assert from "node:assert/strict";
import type { DialogUI } from "../../onboarding/menu/dialogs.ts";
import { journal } from "../support/journal.js";

export type MenuScreen = {
  readonly title: string;
  readonly answer: (value: string | undefined) => void;
  readonly signal: AbortSignal | undefined;
} & (
  | {
      readonly kind: "select";
      readonly choices: ReadonlyArray<string>;
      readonly permission: boolean;
    }
  | { readonly kind: "input" }
);

export function terminalMenu(
  signal?: AbortSignal,
  options: { readonly keepResult?: boolean; readonly showPages?: boolean } = {},
) {
  const screens = journal<MenuScreen>();
  let pageText: Array<string> = [];
  const offer = async (
    title: string,
    dialogSignal: AbortSignal | undefined,
    fields:
      | { kind: "select"; choices: ReadonlyArray<string>; permission: boolean }
      | { kind: "input" },
  ): Promise<string | undefined> => {
    if (dialogSignal?.aborted === true) {
      return undefined;
    }
    if (
      options.showPages !== true &&
      fields.kind === "select" &&
      fields.choices.includes("Next page")
    ) {
      pageText.push(pageText.length === 0 ? title : title.slice(title.indexOf("\n") + 1));
      return "Next page";
    }
    const mergedTitle =
      pageText.length === 0
        ? title
        : [...pageText, title.slice(title.indexOf("\n") + 1)].join("\n");
    pageText = [];
    const reply = Promise.withResolvers<string | undefined>();
    const abort = () => {
      reply.resolve(undefined);
    };
    dialogSignal?.addEventListener("abort", abort, { once: true });
    let used = false;
    screens.record({
      ...fields,
      title: mergedTitle,
      signal: dialogSignal,
      answer: (value) => {
        assert(!used, `Already answered: ${mergedTitle}`);
        assert(
          fields.kind === "input" || value === undefined || fields.choices.includes(value),
          `Answer ${JSON.stringify(value)} is not offered by ${mergedTitle}. Options: ${JSON.stringify(fields.kind === "select" ? fields.choices : [])}`,
        );
        used = true;
        reply.resolve(value);
      },
    });
    if (options.keepResult !== true && fields.kind === "select" && fields.choices[0] === "Close") {
      reply.resolve("Close");
    }
    try {
      return await reply.promise;
    } finally {
      dialogSignal?.removeEventListener("abort", abort);
    }
  };
  const ui: DialogUI = {
    select: async (title, choices, opts) =>
      offer(title, opts?.signal, {
        kind: "select",
        choices,
        permission: opts?.blockedKind === "permission",
      }),
    input: async (title, _placeholder, opts) => offer(title, opts?.signal, { kind: "input" }),
  };
  const context = { mode: "tui" as const, hasUI: true, signal, ui };

  return { context, screens: screens.items, screen: screens.at };
}

export async function answer(
  menu: ReturnType<typeof terminalMenu>,
  index: number,
  value: string | undefined,
): Promise<MenuScreen> {
  const dialog = await menu.screen(index);
  dialog.answer(value);
  return dialog;
}
