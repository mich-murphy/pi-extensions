import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const ZONE_START = "\u001B]133;A\u0007";
const ZONE_END = "\u001B]133;B\u0007";

export type PromptSpan = {
  readonly start: number;
  readonly end: number;
  readonly lastText: number;
  readonly text: string;
};

export type PromptIndex = ReadonlyArray<{
  readonly start: number;
  readonly lastText: number;
  readonly text: string;
}>;

export function promptSpans(lines: ReadonlyArray<string>, from = 0): Array<PromptSpan> {
  const spans: Array<PromptSpan> = [];
  let open: { start: number; lastText: number; parts: Array<string> } | undefined;

  for (const [offset, line] of lines.slice(from).entries()) {
    const index = from + offset;

    if (line.startsWith(ZONE_START) && line !== ZONE_START) {
      open = { start: index, lastText: -1, parts: [] };
    }

    if (open === undefined) {
      continue;
    }

    const text = stripTerminalSequences(line).trim();

    if (text !== "") {
      open.parts.push(text);
      open.lastText = index;
    }

    if (line.startsWith(ZONE_END) || line.startsWith(ZONE_START + ZONE_END)) {
      spans.push({
        start: open.start,
        end: index,
        lastText: open.lastText,
        text: open.parts.join(" "),
      });
      open = undefined;
    }
  }

  return spans;
}

export function labelPrompts(
  spans: ReadonlyArray<PromptSpan>,
  texts?: ReadonlyArray<string>,
): PromptIndex {
  return spans.map((span, index) => ({
    ...span,
    text: texts?.[index] ?? span.text,
  }));
}

export function selectPrompt(index: PromptIndex, scrollTop: number): string | undefined {
  let low = 0;
  let high = index.length;

  while (low !== high) {
    const middle = (low + high) >>> 1;

    if ((index[middle]?.start ?? Number.POSITIVE_INFINITY) <= scrollTop) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const prompt = index[low - 1];

  if (prompt === undefined || prompt.lastText >= scrollTop) {
    return undefined;
  }

  return prompt.text.trim().length === 0 ? undefined : prompt.text;
}

export function contextRow(text: string, width: number): string {
  const safe = stripTerminalSequences(text).replaceAll(/\p{Cc}/gu, " ");

  const row = stripTerminalSequences(truncateToWidth(`❯ ${safe}`, width, "…"));

  return row + " ".repeat(Math.max(0, width - visibleWidth(row)));
}
