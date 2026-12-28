import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { lookup } from "mrmime";
import { INDEX_FILES } from "../entry.ts";
import {
  ASSETS,
  MAX_RENDER_BYTES,
  canRender,
  render,
  renderPlaceholder,
  renderedPath,
} from "../render.ts";
import type { Accounts } from "./accounts.ts";
import type { Blobs } from "./blobs.ts";
import { openContentAddress } from "./content-address.ts";
import { ArtifactError } from "./model.ts";
import type { StoredFile } from "./model.ts";
import type { Store } from "./store.ts";

const COOKIE = "__Secure-view";
const ASSET_NAMES = new Set(Object.values(ASSETS));
const SECRET = "[A-Za-z0-9_-]{43}";
const PLAIN = "text/plain; charset=utf-8";
const PAGE = "text/html; charset=utf-8";
const DOWNLOAD = "application/octet-stream";
const INLINE =
  /^(?:text\/(?:html|css|javascript)|application\/(?:json|wasm)|(?:image|audio|video|font)\/[\w.+-]+)$/u;

export type ContentOptions = {
  readonly url: string;
  readonly appOrigin: string;
  readonly accounts: Accounts;
  readonly store: Store;
  readonly blobs: Blobs;
  readonly readAsset: (name: string) => Promise<Uint8Array<ArrayBuffer>>;
  readonly report: (event: string) => void;
};

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function servedType({ path, type }: StoredFile): string {
  if (type.startsWith("text/plain")) {
    return PLAIN;
  }

  const known = lookup(path) ?? DOWNLOAD;

  if (INLINE.test(known) && known !== "image/svg+xml") {
    return known.startsWith("text/") ? `${known}; charset=utf-8` : known;
  }

  return known.startsWith("text/") && known !== "text/xml" ? PLAIN : known;
}

function isInline(type: string): boolean {
  const [name = ""] = type.split(";");

  return type === PLAIN || (INLINE.test(name) && name !== "image/svg+xml");
}

function entryPath(file: StoredFile): string {
  const shown = isInline(servedType(file)) && !canRender(file.path);

  return shown ? file.path : renderedPath(file.path);
}

function findFile(files: ReadonlyArray<StoredFile>, path: string) {
  const names =
    path === "" || path.endsWith("/")
      ? INDEX_FILES.map((name) => `${path}${canRender(name) ? renderedPath(name) : name}`)
      : [path];
  const found = names.find((name) =>
    files.some((file) => file.path === name || renderedPath(file.path) === name),
  );

  return {
    file: files.find((candidate) => candidate.path === found),
    source: files.find((candidate) => renderedPath(candidate.path) === found),
  };
}

function parseRange(header: string | undefined): string | undefined {
  return header !== undefined && /^bytes=(?:\d+-\d*|-\d+)$/u.test(header) ? header : undefined;
}

function isRangeError(error: unknown): boolean {
  return error instanceof Error && error.name === "InvalidRange";
}

export function createContent(options: ContentOptions) {
  const { accounts, appOrigin, blobs, readAsset, report, store, url } = options;
  const address = openContentAddress(url);
  const { base } = address;
  const app = new Hono();

  const headersFor = (type: string, hosts: ReadonlyArray<string>): Record<string, string> => {
    const sources = ["'self'", ...hosts.map((host) => `https://${host}`)].join(" ");

    return {
      "cache-control": "private, no-store",
      "content-security-policy": [
        `default-src ${sources}`,
        `script-src ${sources} 'unsafe-inline' 'unsafe-eval'`,
        `style-src ${sources} 'unsafe-inline'`,
        `img-src ${sources} data: blob:`,
        `font-src ${sources} data: blob:`,
        `media-src ${sources} data: blob:`,
        "object-src 'none'",
        "worker-src 'none'",
        "frame-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        `frame-ancestors ${appOrigin}`,
      ].join("; "),
      "content-type": type,
      "cross-origin-resource-policy": "same-origin",
      "origin-agent-cluster": "?1",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    };
  };

  const refuse = (status: 403 | 404 | 410 | 500, message: string): Response =>
    new Response(`${message}\n`, { status, headers: headersFor(PLAIN, []) });

  const fileHeaders = (file: StoredFile, hosts: ReadonlyArray<string>): Headers => {
    const type = servedType(file);
    const headers = new Headers(headersFor(type, hosts));
    headers.set("accept-ranges", "bytes");

    if (!isInline(type)) {
      headers.set("content-disposition", "attachment");
    }

    return headers;
  };

  const sendFile = async (
    c: Context,
    file: StoredFile,
    hosts: ReadonlyArray<string>,
  ): Promise<Response> => {
    const headers = fileHeaders(file, hosts);

    try {
      const { body, length, range } = await blobs.read(file.key, parseRange(c.req.header("range")));
      headers.set("content-length", String(length ?? file.bytes));

      if (range !== undefined) {
        headers.set("content-range", range);
      }

      return new Response(body.transformToWebStream(), {
        status: range === undefined ? 200 : 206,
        headers,
      });
    } catch (error) {
      if (!isRangeError(error)) {
        throw error;
      }

      headers.set("content-range", `bytes */${file.bytes}`);

      return new Response(null, { status: 416, headers });
    }
  };

  const sendPage = async (
    source: StoredFile,
    files: ReadonlyArray<StoredFile>,
    hosts: ReadonlyArray<string>,
  ): Promise<Response> => {
    const { bytes, key, path } = source;
    let page: string | undefined;

    if (canRender(path) && bytes <= MAX_RENDER_BYTES) {
      const { body } = await blobs.read(key);
      const paths = new Set(files.map((file) => file.path));
      const rendered = [...paths].filter(
        (candidate) => canRender(candidate) && !paths.has(renderedPath(candidate)),
      );
      page = render({
        path,
        text: await body.transformToString(),
        rendered: new Set(rendered),
        assets: `${base}/assets/`,
      })?.html;
    }

    return new Response(page ?? renderPlaceholder(path), { headers: headersFor(PAGE, hosts) });
  };

  app.onError((error) => {
    if (error instanceof ArtifactError) {
      return refuse(404, "This artifact does not exist, or it has expired.");
    }

    report(`content failed: ${error.name}`);

    return refuse(500, "Something went wrong. Reload the page.");
  });
  app.notFound(() => refuse(404, "Not found."));
  app.use(async (c, next) => {
    if (!address.serves(new URL(c.req.url).origin)) {
      return refuse(404, "Not found.");
    }

    await next();

    return undefined;
  });

  app.get("/assets/:name", async (c) => {
    const name = c.req.param("name");

    if (!ASSET_NAMES.has(name)) {
      return refuse(404, "Not found.");
    }

    const headers = new Headers(headersFor(`${lookup(name) ?? DOWNLOAD}; charset=utf-8`, []));
    headers.set("cache-control", "public, max-age=31536000, immutable");

    return new Response(await readAsset(name), { headers });
  });

  app.get(`/t/:ticket{${SECRET}}`, async (c) => {
    const ticket = await accounts.takeTicket(c.req.param("ticket"));
    const view = ticket && (await accounts.readView(ticket.view, ticket.secret));

    if (ticket === undefined || view === undefined) {
      return refuse(410, "This view has ended. Reload the page.");
    }

    if (!address.servesArtifact(new URL(c.req.url).origin, view.artifactId)) {
      return refuse(404, "Not found.");
    }

    const files = await store.readManifest(view.person, view.artifactId, view.version);
    const entry = files.find(({ path }) => path === ticket.entry);

    if (entry === undefined) {
      return refuse(404, "Not found.");
    }

    const folder = `${base}/v/${ticket.view}/`;
    const path = entryPath(entry)
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const headers = headersFor(PLAIN, []);

    for (const [name, value] of Object.entries(headers)) {
      c.header(name, value);
    }

    if (!address.separate) {
      c.header("clear-site-data", '"storage"');
    }

    setCookie(c, COOKIE, ticket.secret, {
      httpOnly: true,
      partitioned: true,
      path: folder,
      sameSite: "None",
      secure: true,
    });

    return c.redirect(`${folder}${path}`);
  });

  app.get(`/v/:view{${SECRET}}/*`, async (c) => {
    const id = c.req.param("view");
    const secret = getCookie(c, COOKIE);
    const view = secret === undefined ? undefined : await accounts.readView(id, secret);

    if (view === undefined) {
      return refuse(403, "Open this artifact from its link, and sign in.");
    }

    const { origin, pathname } = new URL(c.req.url);

    if (!address.servesArtifact(origin, view.artifactId)) {
      return refuse(404, "Not found.");
    }

    const files = await store.readManifest(view.person, view.artifactId, view.version);
    const { file, source } = findFile(files, safeDecode(pathname.slice(`/v/${id}/`.length)));

    if (file !== undefined) {
      return sendFile(c, file, view.hosts);
    }

    return source === undefined ? refuse(404, "Not found.") : sendPage(source, files, view.hosts);
  });

  return app;
}
