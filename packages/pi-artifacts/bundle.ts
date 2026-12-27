import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { lookup } from "mrmime";
import { canRender, render, renderedPath } from "./render.ts";

const MERMAID_URL = "https://cdn.jsdelivr.net/npm/mermaid@13.0.0/dist/mermaid.min.js";
const MAX_FILES = 500;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_RENDER_BYTES = 5 * 1024 * 1024;
const INDEX_FILES = ["index.html", "index.htm", "index.md"];
const TEXT_TYPE = "text/plain; charset=utf-8";

export type BundleFile = {
  readonly path: string;
  readonly type: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
};

export type Bundle = {
  readonly title: string;
  readonly entry: string;
  readonly files: ReadonlyArray<BundleFile>;
  readonly bytes: number;
  readonly skipped: ReadonlyArray<string>;
};

export type SessionExporter = (sessionFile: string) => Promise<Uint8Array<ArrayBuffer>>;

type Found = { readonly path: string; readonly absolute: string; readonly size: number };

function decodeText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function contentType(path: string, text: string | undefined): string {
  const type = lookup(path);

  if (text === undefined) {
    return type ?? "application/octet-stream";
  }

  if (type === undefined || /^(?:audio|video)\//u.test(type)) {
    return TEXT_TYPE;
  }

  return type.startsWith("text/") ? `${type}; charset=utf-8` : type;
}

async function findFiles(root: string): Promise<{ found: Array<Found>; skipped: Array<string> }> {
  const found: Array<Found> = [];
  const skipped: Array<string> = [];

  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const absolute = join(directory, entry.name);
        const path = relative(root, absolute).split(sep).join("/");

        if (entry.name.startsWith(".") || entry.name === "node_modules") {
          skipped.push(path);
        } else if (entry.isDirectory()) {
          await visit(absolute);
        } else if (entry.isFile()) {
          const { size } = await stat(absolute);
          found.push({ path, absolute, size });
        } else {
          skipped.push(path);
        }
      }),
    );
  };

  await visit(root);

  return {
    found: found.toSorted((left, right) => left.path.localeCompare(right.path)),
    skipped: skipped.toSorted((left, right) => left.localeCompare(right)),
  };
}

function checkLimits(found: ReadonlyArray<Found>): void {
  if (found.length > MAX_FILES) {
    throw new Error(`That folder has ${found.length} files. The limit is ${MAX_FILES}.`);
  }

  let total = 0;

  for (const { size } of found) {
    total += size;
  }

  if (total > MAX_BYTES) {
    throw new Error(
      `That is ${Math.ceil(total / 1024 / 1024)} MB. The limit is ${MAX_BYTES / 1024 / 1024} MB.`,
    );
  }
}

function isSession(path: string, text: string): boolean {
  if (!path.endsWith(".jsonl")) {
    return false;
  }

  const [first = ""] = text.split("\n", 1);

  return /^\{\s*"type"\s*:\s*"session"/u.test(first);
}

function htmlTitle(text: string): string | undefined {
  const title = /<title[^>]*>(?<title>[^<]+)<\/title>/iu.exec(text)?.groups?.title?.trim();

  return title === "" ? undefined : title;
}

type Prepared = {
  readonly source: BundleFile;
  readonly page: BundleFile | undefined;
  readonly title: string | undefined;
};

async function prepare(
  file: Found,
  rendered: ReadonlySet<string>,
  exportSession: SessionExporter,
): Promise<Prepared> {
  const { path } = file;
  const bytes = await readFile(file.absolute);
  const text = decodeText(bytes);
  const source = { path, bytes, type: contentType(path, text) };
  const pagePath = renderedPath(path);
  const type = "text/html; charset=utf-8";

  if (text === undefined) {
    return { source, page: undefined, title: undefined };
  }

  if (isSession(path, text)) {
    return {
      source,
      page: { path: pagePath, type, bytes: await exportSession(file.absolute) },
      title: "Pi session",
    };
  }

  const page = rendered.has(path)
    ? render({ path, text, rendered, mermaidUrl: MERMAID_URL })
    : undefined;

  return page === undefined
    ? { source, page: undefined, title: /\.html?$/iu.test(path) ? htmlTitle(text) : undefined }
    : {
        source,
        page: { path: pagePath, type, bytes: new TextEncoder().encode(page.html) },
        title: page.title,
      };
}

export async function bundle(root: string, exportSession: SessionExporter): Promise<Bundle> {
  const info = await stat(root);
  const name = basename(root);
  const { found, skipped } = info.isDirectory()
    ? await findFiles(root)
    : { found: [{ path: name, absolute: root, size: info.size }], skipped: [] };
  const entryPath = info.isDirectory()
    ? INDEX_FILES.find((index) => found.some((file) => file.path === index))
    : name;

  if (entryPath === undefined) {
    throw new Error(
      "That folder has no index.html or index.md. Add one, or publish a single file.",
    );
  }

  checkLimits(found);
  const paths = new Set(found.map((file) => file.path));
  const rendered = new Set(
    found
      .filter(
        ({ path, size }) =>
          canRender(path) && size <= MAX_RENDER_BYTES && !paths.has(renderedPath(path)),
      )
      .map((file) => file.path),
  );
  const prepared = await Promise.all(
    found.map(async (file) => prepare(file, rendered, exportSession)),
  );
  const entry = prepared.find((file) => file.source.path === entryPath);
  const files = prepared.flatMap(({ source, page }) =>
    page === undefined ? [source] : [source, page],
  );
  let bytes = 0;

  for (const file of files) {
    bytes += file.bytes.byteLength;
  }

  return {
    title: entry?.title ?? name,
    entry: entry?.page?.path ?? entryPath,
    files,
    bytes,
    skipped,
  };
}
