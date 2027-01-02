import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { visibleText } from "../../adapter/config.ts";

export type DialogUI = Pick<ExtensionContext["ui"], "select" | "input">;

function dialogText(value: string): string {
  return visibleText(value.toWellFormed()).replaceAll(
    /[\u061c\u200e\u200f\u2028\u2029]/gu,
    (character) => `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`,
  );
}

export function displayValue(value: string): string {
  return dialogText(value)
    .replaceAll("\n", String.raw`\n`)
    .replaceAll("\t", String.raw`\t`);
}

export function dialogs(ui: DialogUI, signal?: AbortSignal) {
  const active = () => signal?.aborted !== true;
  const lifetime = signal === undefined ? undefined : { signal };

  return {
    active,
    select: async (title: string, options: ReadonlyArray<string>, permission = false) => {
      if (!active()) {
        return undefined;
      }
      const shown = options.map((option) => dialogText(option));
      const answer = await ui.select(dialogText(title), shown, {
        ...lifetime,
        ...(permission ? { blockedKind: "permission" } : null),
      });
      return active() && answer !== undefined ? options[shown.indexOf(answer)] : undefined;
    },
    input: async (title: string) => {
      if (!active()) {
        return undefined;
      }
      const answer = await ui.input(dialogText(title), undefined, lifetime);
      return active() ? answer : undefined;
    },
  };
}

export type Dialogs = ReturnType<typeof dialogs>;

const PAGE_WIDTH = 64;
const PAGE_HEIGHT = 6;
const NEXT = "Next page";
const BACK = "Back";

function paragraphs(line: string): Array<string> {
  if (wrapTextWithAnsi(line, PAGE_WIDTH).length <= PAGE_HEIGHT) {
    return [line];
  }
  const result: Array<string> = [];
  let paragraph = "";
  for (const word of line.trim().split(/\s+/u)) {
    const next = paragraph === "" ? word : `${paragraph} ${word}`;
    if (paragraph !== "" && wrapTextWithAnsi(next, PAGE_WIDTH).length > PAGE_HEIGHT) {
      result.push(paragraph);
      paragraph = word;
    } else {
      paragraph = next;
    }
  }
  return [...result, paragraph];
}

export async function readPages(
  dialog: Dialogs,
  title: string,
  lines: ReadonlyArray<string>,
  close: string,
  approve?: string,
): Promise<boolean> {
  const pages: Array<Array<string>> = [[]];
  let page = pages[0] ?? [];
  let remaining = PAGE_HEIGHT;
  const bodyLines = lines
    .flatMap((text) => dialogText(text).split("\n"))
    .flatMap((line) => paragraphs(line));
  for (const line of bodyLines) {
    const wrapped = wrapTextWithAnsi(line, PAGE_WIDTH);
    const entries = wrapped.length > PAGE_HEIGHT ? wrapped : [line];
    for (const entry of entries) {
      const height = entries.length === 1 ? wrapped.length : 1;
      if (height > remaining) {
        page = [];
        pages.push(page);
        remaining = PAGE_HEIGHT;
      }
      page.push(entry);
      remaining -= height;
    }
  }
  const count = pages.length;
  const present = async (index: number): Promise<boolean> => {
    const last = index === count - 1;
    const heading = count === 1 ? title : `${title} (${index + 1}/${count})`;
    const body = [heading, ...(pages[index] ?? [])].join("\n");
    if (last) {
      const choices = approve === undefined ? [close] : [BACK, approve];
      const answer = await dialog.select(body, choices, approve !== undefined);
      return answer === (approve ?? close);
    }
    return (await dialog.select(body, [BACK, NEXT])) === NEXT && present(index + 1);
  };
  return present(0);
}

export async function showReport(
  dialog: Dialogs,
  title: string,
  lines: ReadonlyArray<string>,
  close = BACK,
): Promise<void> {
  await readPages(dialog, title, lines, close);
}
