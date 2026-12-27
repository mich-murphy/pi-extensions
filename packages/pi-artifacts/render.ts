import { basename, dirname, extname, join } from "node:path/posix";
import { parse as parseCsv } from "csv-parse/sync";
import GithubSlugger from "github-slugger";
import { Marked } from "marked";

export const MAX_RENDER_BYTES = 5 * 1024 * 1024;
export const INDEX_FILES = [
  "index.html",
  "index.htm",
  "index.md",
  "index.mmd",
  "index.mermaid",
  "index.csv",
  "index.json",
  "index.jsonl",
  "index.ndjson",
  "index.cast",
];
export const ASSETS = {
  mermaid: "mermaid-13.0.0.min.js",
  player: "asciinema-player-3.19.0.min.js",
  playerStyle: "asciinema-player-3.19.0.css",
};
const MAX_ROWS = 5000;
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\],:]|[^\s{}[\],:"]+/gu;
const OPENERS = new Set(["{", "["]);
const CLOSERS = new Set(["}", "]"]);
const EXTERNAL_LINK = /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/iu;
const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const STYLE = `
:root{color-scheme:light dark;--fg:#1c1f21;--muted:#67655d;--bg:#fff;--soft:#f5f4f0;--edge:#d6d3ca;--link:#9f5510}
@media(prefers-color-scheme:dark){:root{--fg:#e6e2d6;--muted:#a39f93;--bg:#0d1117;--soft:#171c23;--edge:#3e454a;--link:#e7a15a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,sans-serif}
main{max-width:50rem;margin:0 auto;padding:2rem 1.25rem}
main.wide{max-width:none}
a{color:var(--link)}
img,svg{max-width:100%}
pre,code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.875em}
code{background:var(--soft);padding:.15em .3em;border-radius:3px}
pre{background:var(--soft);padding:1rem;overflow:auto;border-radius:6px}
pre code{padding:0;background:none}
pre.mermaid{background:none;text-align:center}
blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid var(--edge);color:var(--muted)}
.scroll{overflow:auto}
table{border-collapse:collapse}
th,td{border:1px solid var(--edge);padding:.35rem .6rem;text-align:left;vertical-align:top}
th{background:var(--soft)}
footer{color:var(--muted);font-size:.875rem;margin-top:2rem}
`;

const LINK_SCRIPT = `<script>addEventListener("click",(event)=>{const link=event.target.closest?.("a[href]");if(!link||link.origin===location.origin)return;event.preventDefault();parent.postMessage({openLink:link.href},"*")});</script>`;

type Rendered = {
  readonly title: string | undefined;
  readonly body: string;
  readonly wide?: boolean;
  readonly mermaid?: boolean;
  readonly player?: boolean;
};

export type Source = {
  readonly path: string;
  readonly text: string;
  readonly rendered: ReadonlySet<string>;
  readonly assets: string;
};

function escapeHtml(text: string): string {
  return text.replaceAll(/[&<>"']/gu, (character) => ENTITIES[character] ?? character);
}

export function renderedPath(path: string): string {
  return `${path}.html`;
}

function mermaidScript(assets: string): string {
  return `<script src="${escapeHtml(assets)}${ASSETS.mermaid}"></script>
<script>mermaid.initialize({startOnLoad:true,securityLevel:"strict",theme:matchMedia("(prefers-color-scheme: dark)").matches?"dark":"default"});</script>`;
}

function playerScript(assets: string): string {
  return `<link rel="stylesheet" href="${escapeHtml(assets)}${ASSETS.playerStyle}">
<script src="${escapeHtml(assets)}${ASSETS.player}"></script>
<script>for(const element of document.querySelectorAll("[data-recording]"))AsciinemaPlayer.create(element.dataset.recording,element,{fit:"width"});</script>`;
}

function mermaidBlock(text: string): string {
  return `<pre class="mermaid">${escapeHtml(text)}</pre>`;
}

function startsLine(token: string, previous: string): boolean {
  const afterOpening = OPENERS.has(previous);

  return CLOSERS.has(token) ? !afterOpening : afterOpening || previous === ",";
}

function formatJson(text: string): string {
  JSON.parse(text);
  let depth = 0;
  let previous = "";
  let output = "";

  for (const token of text.match(JSON_TOKEN) ?? []) {
    depth -= CLOSERS.has(token) ? 1 : 0;
    output += startsLine(token, previous) ? `\n${"  ".repeat(depth)}` : "";
    output += token === ":" ? ": " : token;
    depth += OPENERS.has(token) ? 1 : 0;
    previous = token;
  }

  return output;
}

function rewriteLink(href: string, source: Source): string {
  const { target, suffix } = /^(?<target>[^?#]*)(?<suffix>.*)$/su.exec(href)?.groups ?? {};

  if (target === undefined || suffix === undefined || EXTERNAL_LINK.test(href)) {
    return href;
  }

  const linked = join(dirname(source.path), safeDecode(target));

  return source.rendered.has(linked) ? `${renderedPath(target)}${suffix}` : href;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function renderMarkdown(source: Source): Rendered {
  let title: string | undefined;
  let mermaid = false;
  const slugger = new GithubSlugger();
  const marked = new Marked({
    walkTokens: (token) => {
      if (token.type === "link") {
        Object.assign(token, { href: rewriteLink(String(token.href), source) });
      }
    },
    renderer: {
      heading({ depth, tokens }) {
        const text = this.parser.parseInline(tokens, this.parser.textRenderer);
        const id = slugger.slug(text);
        title ??= text;

        return `<h${depth} id="${escapeHtml(id)}">${this.parser.parseInline(tokens)}</h${depth}>\n`;
      },
      code: ({ lang, text }) => {
        if (lang !== "mermaid") {
          return false;
        }

        mermaid = true;

        return mermaidBlock(text);
      },
    },
  });
  const body = marked.parse(source.text, { async: false });

  return { title, body, mermaid };
}

function tableRow(tag: "th" | "td", row: ReadonlyArray<string>): string {
  return `<tr>${row.map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("")}</tr>`;
}

function renderTable({ path, text }: Source): Rendered {
  const rows: ReadonlyArray<ReadonlyArray<string>> = parseCsv(text, {
    bom: true,
    delimiter: extname(path).toLowerCase() === ".tsv" ? "\t" : ",",
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
  });
  const [header = [], ...records] = rows;
  const shown = records.slice(0, MAX_ROWS);
  const note =
    shown.length < records.length
      ? `<p>Showing the first ${shown.length} of ${records.length} rows. The source has them all.</p>`
      : "";

  return {
    title: undefined,
    wide: true,
    body: `${note}<div class="scroll"><table><thead>${tableRow("th", header)}</thead><tbody>${shown.map((row) => tableRow("td", row)).join("")}</tbody></table></div>`,
  };
}

function renderJson({ text }: Source): Rendered {
  return { title: undefined, wide: true, body: `<pre>${escapeHtml(formatJson(text))}</pre>` };
}

function renderJsonLines({ text }: Source): Rendered {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const shown = lines.slice(0, MAX_ROWS);
  const note =
    shown.length < lines.length
      ? `<p>Showing the first ${shown.length} of ${lines.length} lines. The source has them all.</p>`
      : "";

  return {
    title: undefined,
    wide: true,
    body: `${note}${shown.map((line) => `<pre>${escapeHtml(formatJson(line))}</pre>`).join("")}`,
  };
}

function renderRecording({ path }: Source): Rendered {
  const source = `./${encodeURIComponent(basename(path))}`;

  return {
    title: undefined,
    wide: true,
    player: true,
    body: `<div data-recording="${escapeHtml(source)}"></div>`,
  };
}

const RENDERERS: Readonly<Record<string, (source: Source) => Rendered>> = {
  ".md": renderMarkdown,
  ".markdown": renderMarkdown,
  ".mmd": ({ text }) => ({ title: undefined, mermaid: true, wide: true, body: mermaidBlock(text) }),
  ".mermaid": ({ text }) => ({
    title: undefined,
    mermaid: true,
    wide: true,
    body: mermaidBlock(text),
  }),
  ".csv": renderTable,
  ".tsv": renderTable,
  ".json": renderJson,
  ".jsonl": renderJsonLines,
  ".ndjson": renderJsonLines,
  ".cast": renderRecording,
};

export function canRender(path: string): boolean {
  return Object.hasOwn(RENDERERS, extname(path).toLowerCase());
}

function wrap(path: string, page: Rendered, assets: string) {
  const name = basename(path);
  const title = page.title ?? name;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main${page.wide === true ? ' class="wide"' : ""}>
${page.body}
<footer><a href="./${encodeURIComponent(name)}">Source: ${escapeHtml(name)}</a></footer>
</main>
${page.mermaid === true ? mermaidScript(assets) : ""}
${page.player === true ? playerScript(assets) : ""}
${LINK_SCRIPT}
</body>
</html>
`;

  return { title, html };
}

export function render(
  source: Source,
): { readonly title: string; readonly html: string } | undefined {
  const renderer = RENDERERS[extname(source.path).toLowerCase()];

  try {
    const page = renderer?.(source);

    return page === undefined ? undefined : wrap(source.path, page, source.assets);
  } catch {
    return undefined;
  }
}

export function renderPlaceholder(path: string): string {
  const name = basename(path);
  const body =
    extname(path).toLowerCase() === ".svg"
      ? `<img src="./${encodeURIComponent(name)}" alt="${escapeHtml(name)}">`
      : `<p>${escapeHtml(name)} can't be shown here. Use the link below to open or download it.</p>`;

  return wrap(path, { title: undefined, body }, "").html;
}
