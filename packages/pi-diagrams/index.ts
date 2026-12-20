import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  Marked,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Token, Tokens } from "@earendil-works/pi-tui";
import { render, toAnsi } from "lovely-mermaid";

type Art = NonNullable<ReturnType<typeof render>>;
type Theme = ExtensionUIContext["theme"];

const WIDTH = 56;
const WARNING = "Mermaid diagram not rendered: ";
const parser = new Marked();

function isMermaid(token: Token): token is Tokens.Code {
  const lang: unknown = "lang" in token ? token.lang : undefined;

  return (
    token.type === "code" &&
    typeof lang === "string" &&
    lang.trim().split(/\s+/u, 1)[0]?.toLowerCase() === "mermaid"
  );
}

function compact(source: string) {
  const frontmatter =
    /^\s*---[ \t]*\n(?:[^\n]*\n)*?[ \t]*---[ \t]*(?:\n|$)/u.exec(source)?.[0] ?? "";
  const body = source
    .slice(frontmatter.length)
    .replaceAll(/^[ \t]*accDescr[ \t]*\{[^}]*\}[ \t]*$(?:\n|$)/gimu, "")
    .replaceAll(/^[ \t]*acc(?:Title|Descr)[ \t]*:(?!:)[^\n]*(?:\n|$)/gimu, "")
    .replace(
      /^(?<header>(?:[ \t]*(?:%%[^\n]*)?\n)*[ \t]*(?:flowchart|graph)[ \t]+)(?:LR|RL)(?=[ \t;\n%]|$)/iu,
      "$<header>TD",
    );

  return render(frontmatter + body);
}

function columns(art: Art): number {
  let width = art.width;

  for (const row of art.plain) {
    width = Math.max(width, visibleWidth(row));
  }

  return width;
}

function codeSpan(line: string): string {
  const content = line.length === 0 ? "\u00a0" : line;
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/gu), ([ticks]) => ticks.length));
  const fence = "`".repeat(longest + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";

  return `${fence}${padding}${content}${padding}${fence}`;
}

function themedLines(art: Art, theme: Theme): ReadonlyArray<string> {
  const foreground = (color: Parameters<Theme["getFgAnsi"]>[0]) =>
    theme.getFgAnsi(color).slice(2, -1);
  const linkLabels = getCapabilities().hyperlinks;
  const styled = art.styled.map((row) =>
    row.map((span) => {
      if (span.href === undefined || (linkLabels && span.role === "text")) {
        return span;
      }

      const unlinked = { ...span };
      delete unlinked.href;

      return unlinked;
    }),
  );

  return toAnsi(
    { ...art, styled },
    {
      border: foreground("borderMuted"),
      text: foreground("text"),
      edge: foreground("accent"),
      edgeLabel: foreground("text"),
      title: `1;${foreground("accent")}`,
    },
  );
}

function piWarning(art: Art, width: number): string | undefined {
  const [warning] = art.warnings;

  if (warning !== undefined) {
    const suffix = art.warnings.length > 1 ? ` (+${art.warnings.length - 1} more)` : "";

    return WARNING + warning + suffix;
  }

  return art.width > width ? `${WARNING}needs ${art.width} columns, ${width} available` : undefined;
}

function originalOffsets(markdown: string): (index: number) => number {
  const crlfs = markdown.matchAll(/\r\n/gu);
  let crlf = crlfs.next().value;
  let extra = 0;
  return (index: number) => {
    while (crlf !== undefined && crlf.index < index + extra) {
      extra += 1;
      crlf = crlfs.next().value;
    }

    return index + extra;
  };
}

function artMarkdown(
  art: Art,
  ui: ExtensionUIContext | undefined,
  before: string,
  after: string,
): string {
  const rows = ui === undefined ? art.plain : themedLines(art, ui.theme);
  const leadingBreak = before !== "" && !before.endsWith("\n\n") ? "\n" : "";
  const trailingBreak = after !== "" && after !== "\n" ? "\n" : "";

  return `${leadingBreak}${rows.map((row) => codeSpan(row)).join("  \n")}\n${trailingBreak}`;
}

function fitsWidth(art: Art | null, width: number): art is Art {
  return art !== null && art.warnings.length === 0 && columns(art) <= width;
}

function rescueWarning(
  diagram: string,
  source: string,
  warningStart: number,
  width: number,
  themed: boolean,
): { art: Art; afterWarning: number } | undefined {
  const newline = source.indexOf("\n", warningStart);

  if (newline === -1) {
    return undefined;
  }

  const line = source.slice(warningStart, newline);

  if (!line.includes(WARNING)) {
    return undefined;
  }

  const [span] = parser.Lexer.lexInline(line);

  if (
    span?.type !== "codespan" ||
    typeof span.text !== "string" ||
    line !== `${codeSpan(span.text)}  `
  ) {
    return undefined;
  }

  const diagnostic = stripTerminalSequences(span.text);
  const standalone = newline + 1 === source.length || source[newline + 1] === "\n";

  if (themed && diagnostic === span.text && !standalone) {
    return undefined;
  }

  const original = render(diagram);

  if (original === null || diagnostic !== piWarning(original, width)) {
    return undefined;
  }

  const art = compact(diagram);

  return fitsWidth(art, width) ? { art, afterWarning: newline + 1 } : undefined;
}

function rescue(markdown: string, width: number, ui: ExtensionUIContext | undefined): string {
  const source = markdown.replaceAll(/\r\n?/gu, "\n");
  const tokens = parser.lexer(source);

  if (tokens.map(({ raw }) => raw).join("") !== source) {
    return markdown;
  }

  const originalOffset = originalOffsets(markdown);
  const parts: Array<string> = [];
  let copied = 0;
  let end = 0;

  for (const token of tokens) {
    const start = end;
    end += token.raw.length;

    if (!isMermaid(token)) {
      continue;
    }

    const warningStart = source.startsWith("\n\n", end) ? end + 2 : end;
    const replacement = rescueWarning(token.text, source, warningStart, width, ui !== undefined);

    if (replacement === undefined) {
      continue;
    }

    const { art, afterWarning } = replacement;
    const before = source.slice(Math.max(0, start - 2), start);
    const after = source[afterWarning] ?? "";
    parts.push(markdown.slice(copied, originalOffset(start)), artMarkdown(art, ui, before, after));
    copied = originalOffset(afterWarning);
  }

  return parts.join("") + markdown.slice(copied);
}

function problem(source: string): string | undefined {
  const original = render(source);

  if (fitsWidth(original, WIDTH)) {
    return undefined;
  }

  const art = original === null ? null : compact(source);

  if (art === null) {
    return "not supported or could not be parsed";
  }

  const warning = art.warnings[0];

  if (warning !== undefined) {
    return truncateToWidth(stripTerminalSequences(warning), WIDTH);
  }

  const width = columns(art);

  return width > WIDTH ? `needs ${width} columns` : undefined;
}

export default function diagrams(pi: ExtensionAPI): void {
  let ui: ExtensionUIContext | undefined;
  let nudged = false;

  pi.on("session_start", (_event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined;
  });

  pi.registerMarkdownTransformer(
    (markdown, { availableWidth, isStreaming }) =>
      isStreaming || !markdown.includes(WARNING) || pi.getSettings().markdown?.mermaid === "off"
        ? markdown
        : rescue(markdown, availableWidth, ui),
    { messageTypes: ["user", "assistant", "summary"] },
  );

  pi.on("before_agent_start", ({ messageType, systemPromptOptions }) => {
    if (messageType === "user") {
      nudged = false;
    }

    systemPromptOptions.sections["pi-diagrams"] =
      `Mermaid diagrams must fit ${WIDTH} terminal columns. For flowcharts use \`flowchart TD\`, with short labels. Omit \`accTitle\` and \`accDescr\`. Do not use \`gantt\` or \`quadrantChart\`. If a diagram will not fit, use a list or table instead.`;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome !== "completed" || !ctx.hasUI || nudged) {
      return undefined;
    }

    const last = event.context.contextMessages.findLast((message) => message.role === "assistant");
    const blocks = last?.content.flatMap((part) =>
      part.type === "text"
        ? parser.lexer(part.text.replace(/^\uFEFF/u, "")).filter((token) => isMermaid(token))
        : [],
    );
    const failures = blocks?.flatMap(({ text }, index) => {
      const reason = problem(text);
      const firstLine = text.trim().split("\n", 1)[0] ?? "";

      return reason === undefined
        ? []
        : [
            `- Diagram ${index + 1} (${truncateToWidth(stripTerminalSequences(firstLine), WIDTH) || "empty"}): ${reason}`,
          ];
    });

    if (failures === undefined || failures.length === 0) {
      return undefined;
    }

    nudged = true;

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: "pi-diagrams",
          content: `Redraw these Mermaid diagrams to fit ${WIDTH} columns or replace them with a list or table. Do not repeat the rest of the reply.\n\n${failures.join("\n")}`,
          display: true,
        },
      ],
      continue: true,
    };
  });
}
