import { extname } from "node:path/posix";
import { lookup } from "mrmime";
import { INDEX_FILES } from "./entry.ts";
import { MAX_RENDER_BYTES, render, renderedPath } from "./render.ts";
import type { PublishFile } from "./service.ts";
import type { Snapshot, SnapshotFile } from "./snapshot.ts";

const TEXT_TYPE = "text/plain; charset=utf-8";
const PAGE_TYPE = "text/html; charset=utf-8";
const OUTSIDE_CONTENT =
  /(?:<(?:script|img|link|iframe|video|audio|source)\b[^>]{0,500}?\b(?:src|href)\s{0,5}=\s{0,5}["']?|url\(\s{0,5}["']?|@import\s{1,5}["']|!\[[^\]]{0,200}\]\()(?:https?:)?\/\/(?<host>[^/"'\s)>]+)/giu;

export type Bundle = {
  readonly title: string;
  readonly entry: string | undefined;
  readonly files: ReadonlyArray<PublishFile>;
  readonly hasSession: boolean;
  readonly outsideHosts: ReadonlyArray<string>;
};

export type SessionExporter = (
  session: Uint8Array<ArrayBuffer>,
) => Promise<Uint8Array<ArrayBuffer>>;

type Source = PublishFile & { readonly text: string | undefined };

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

function readSource({ bytes, path }: SnapshotFile): Source {
  const text = decodeText(bytes);

  return { path, bytes, text, type: contentType(path, text) };
}

function isSession({ path, text = "" }: Source): boolean {
  return path.endsWith(".jsonl") && /^\{\s*"type"\s*:\s*"session"/u.test(text);
}

function titleOf(source: Source | undefined): string | undefined {
  if (source?.text === undefined || source.bytes.byteLength > MAX_RENDER_BYTES) {
    return undefined;
  }

  if (isSession(source)) {
    return "Pi session";
  }

  const { path, text } = source;

  return /\.html?$/iu.test(path)
    ? /<title[^>]*>(?<title>[^<]+)<\/title>/iu.exec(text)?.groups?.title
    : render({ path, text, rendered: new Set(), assets: "" })?.title;
}

function findOutsideHosts(sources: ReadonlyArray<Source>): ReadonlyArray<string> {
  const hosts = sources.flatMap(({ path, text = "" }) =>
    /\.(?:html?|css|md|markdown)$/iu.test(path)
      ? [...text.matchAll(OUTSIDE_CONTENT)].map((match) => match.groups?.host ?? "")
      : [],
  );

  return [...new Set(hosts)].toSorted((left, right) => left.localeCompare(right));
}

function publishedPath(path: string, folder: boolean): string {
  const index = `index${extname(path).toLowerCase()}`;

  return !folder && INDEX_FILES.includes(index) ? index : path;
}

export async function bundle(
  name: string,
  snapshot: Snapshot,
  exportSession: SessionExporter,
): Promise<Bundle> {
  const sources = snapshot.files.map(({ bytes, path }) =>
    readSource({ bytes, path: publishedPath(path, snapshot.folder) }),
  );

  if (sources.length === 0) {
    throw new Error("There is nothing to publish. Every file is hidden, linked or ignored by Git.");
  }

  const paths = new Set(sources.map(({ path }) => path));
  const entry = snapshot.folder ? INDEX_FILES.find((path) => paths.has(path)) : sources[0]?.path;
  const sessions = sources.filter(
    (source) => isSession(source) && !paths.has(renderedPath(source.path)),
  );
  const pages = await Promise.all(
    sessions.map(async ({ bytes, path }) => ({
      path: renderedPath(path),
      type: PAGE_TYPE,
      bytes: await exportSession(bytes),
    })),
  );

  return {
    title: titleOf(sources.find(({ path }) => path === entry)) ?? name,
    entry,
    files: [...sources.map(({ bytes, path, type }) => ({ path, type, bytes })), ...pages],
    hasSession: sources.some((source) => isSession(source)),
    outsideHosts: findOutsideHosts(sources),
  };
}
