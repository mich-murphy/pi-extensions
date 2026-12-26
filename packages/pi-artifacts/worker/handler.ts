export const RETENTION_DAYS = 30;
export const STORAGE_PREFIX = "artifacts/";

const RETENTION_MS = RETENTION_DAYS * 86_400_000;
const INDEX_PREFIX = `${STORAGE_PREFIX}index/`;
const FILES_PREFIX = `${STORAGE_PREFIX}files/`;
const COMMIT_ATTEMPTS = 3;
const ID = /^[\w-]{22}$/u;
const VERSION = /^[1-9]\d{0,8}$/u;
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";

export type StoredObject = {
  readonly key: string;
  readonly customMetadata?: Record<string, string>;
};

export type StoredBody = {
  readonly body: ReadableStream;
  readonly etag: string;
  readonly httpEtag: string;
  readonly httpMetadata?: { readonly contentType?: string };
  readonly text: () => Promise<string>;
};

export type PutOptions = {
  readonly httpMetadata?: { readonly contentType: string };
  readonly customMetadata?: Record<string, string>;
  readonly onlyIf?: { readonly etagMatches: string } | { readonly etagDoesNotMatch: string };
};

export type Bucket = {
  readonly get: (key: string) => Promise<StoredBody | null>;
  readonly put: (
    key: string,
    value: ReadableStream | string,
    options: PutOptions,
  ) => Promise<object | null>;
  readonly list: (options: {
    readonly prefix: string;
    readonly cursor?: string;
    readonly include?: Array<"customMetadata">;
  }) => Promise<{
    readonly objects: ReadonlyArray<StoredObject>;
    readonly truncated: boolean;
    readonly cursor?: string;
  }>;
  readonly delete: (keys: Array<string>) => Promise<void>;
};

export type Environment = {
  readonly BUCKET: Bucket;
  readonly TOKEN_SHA256: string;
};

export type Draft = {
  readonly upload: string;
  readonly title: string;
  readonly entry: string;
  readonly files: number;
  readonly bytes: number;
};

type Release = Draft & {
  readonly version: number;
  readonly publishedAt: number;
};

type Exchange = {
  readonly request: Request;
  readonly bucket: Bucket;
  readonly now: number;
};

function isDraft(value: unknown): value is Draft {
  return (
    typeof value === "object" &&
    value !== null &&
    "upload" in value &&
    typeof value.upload === "string" &&
    ID.test(value.upload) &&
    "title" in value &&
    typeof value.title === "string" &&
    "entry" in value &&
    typeof value.entry === "string" &&
    "files" in value &&
    typeof value.files === "number" &&
    "bytes" in value &&
    typeof value.bytes === "number"
  );
}

function isRelease(value: unknown): value is Release {
  return (
    isDraft(value) &&
    "version" in value &&
    typeof value.version === "number" &&
    "publishedAt" in value &&
    typeof value.publishedAt === "number"
  );
}

function parseList<T>(text: string, accepts: (value: unknown) => value is T): Array<T> {
  try {
    const value: unknown = JSON.parse(text);

    return (Array.isArray(value) ? value : [value]).filter((item) => accepts(item));
  } catch {
    return [];
  }
}

function decodeSegments(segments: ReadonlyArray<string>): string | undefined {
  try {
    return segments.map((segment) => decodeURIComponent(segment)).join("/");
  } catch {
    return undefined;
  }
}

function plain(status: number, message: string): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function notFound(): Response {
  return plain(404, "This artifact does not exist, or it has expired.");
}

function json(value: object, status = 200): Response {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

function isLive(release: Release, now: number): boolean {
  return now < release.publishedAt + RETENTION_MS;
}

function describe(id: string, release: Release) {
  return {
    id,
    version: release.version,
    title: release.title,
    files: release.files,
    bytes: release.bytes,
    publishedAt: new Date(release.publishedAt).toISOString(),
    expiresAt: new Date(release.publishedAt + RETENTION_MS).toISOString(),
  };
}

async function readReleases(bucket: Bucket, id: string, now: number) {
  const stored = await bucket.get(INDEX_PREFIX + id);

  if (stored === null) {
    return { etag: undefined, live: [] };
  }

  const releases = parseList(await stored.text(), isRelease);

  return { etag: stored.etag, live: releases.filter((release) => isLive(release, now)) };
}

async function listAll(
  bucket: Bucket,
  prefix: string,
  cursor?: string,
): Promise<ReadonlyArray<StoredObject>> {
  const page = await bucket.list({
    prefix,
    include: ["customMetadata"],
    ...(cursor === undefined ? null : { cursor }),
  });

  return page.truncated && page.cursor !== undefined
    ? [...page.objects, ...(await listAll(bucket, prefix, page.cursor))]
    : page.objects;
}

async function deleteAll(bucket: Bucket, prefix: string): Promise<void> {
  const page = await bucket.list({ prefix });

  if (page.objects.length > 0) {
    await bucket.delete(page.objects.map((object) => object.key));
    await deleteAll(bucket, prefix);
  }
}

async function commit(
  exchange: Exchange,
  id: string,
  draft: Draft,
  attemptsLeft: number,
): Promise<Response> {
  const { bucket, now, request } = exchange;
  const { etag, live } = await readReleases(bucket, id, now);
  const latest = live.at(-1);

  if (request.method === "PUT" && latest === undefined) {
    return notFound();
  }

  const release: Release = {
    upload: draft.upload,
    title: draft.title,
    entry: draft.entry,
    files: draft.files,
    bytes: draft.bytes,
    version: (latest?.version ?? 0) + 1,
    publishedAt: now,
  };
  const saved = await bucket.put(INDEX_PREFIX + id, JSON.stringify([...live, release]), {
    customMetadata: { latest: encodeURIComponent(JSON.stringify(release)) },
    onlyIf: etag === undefined ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
  });

  if (saved !== null) {
    return json(describe(id, release));
  }

  return attemptsLeft > 1
    ? commit(exchange, id, draft, attemptsLeft - 1)
    : plain(409, "Another publish changed this artifact at the same time. Try again.");
}

async function listArtifacts({ bucket, now }: Exchange): Promise<Response> {
  const objects = await listAll(bucket, INDEX_PREFIX);
  const artifacts = objects.flatMap((object) => {
    const latest = parseList(
      decodeSegments([object.customMetadata?.latest ?? ""]) ?? "",
      isRelease,
    );

    return latest
      .filter((release) => isLive(release, now))
      .map((release) => describe(object.key.slice(INDEX_PREFIX.length), release));
  });

  return json({
    artifacts: artifacts.toSorted((left, right) =>
      right.publishedAt.localeCompare(left.publishedAt),
    ),
  });
}

async function artifactApi(exchange: Exchange, id: string): Promise<Response> {
  const { bucket, now, request } = exchange;

  switch (request.method) {
    case "GET": {
      const { live } = await readReleases(bucket, id, now);

      return live.length === 0
        ? notFound()
        : json({ versions: live.map((release) => describe(id, release)).toReversed() });
    }
    case "POST":
    case "PUT": {
      const [draft] = parseList(await request.text(), isDraft);

      return draft === undefined
        ? plain(400, "The artifact description is not valid.")
        : commit(exchange, id, draft, COMMIT_ATTEMPTS);
    }
    case "DELETE": {
      await bucket.delete([INDEX_PREFIX + id]);
      await deleteAll(bucket, `${FILES_PREFIX}${id}/`);

      return json({ deleted: id });
    }
    default: {
      return plain(405, "Method not allowed.");
    }
  }
}

async function storeFile(
  { bucket, request }: Exchange,
  segments: ReadonlyArray<string>,
): Promise<Response> {
  const [id = "", upload = "", ...rest] = segments;
  const path = decodeSegments(rest);

  if (
    request.method !== "PUT" ||
    !ID.test(id) ||
    !ID.test(upload) ||
    path === undefined ||
    path === ""
  ) {
    return plain(400, "The upload is not valid.");
  }

  await bucket.put(`${FILES_PREFIX}${id}/${upload}/${path}`, request.body ?? "", {
    httpMetadata: {
      contentType: request.headers.get("content-type") ?? "application/octet-stream",
    },
  });

  return json({ stored: path }, 201);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function api(
  exchange: Exchange,
  tokenHash: string,
  segments: ReadonlyArray<string>,
): Promise<Response> {
  const token = /^Bearer (?<token>\S+)$/u.exec(exchange.request.headers.get("authorization") ?? "")
    ?.groups?.token;

  if (token === undefined || (await sha256(token)) !== tokenHash) {
    return plain(401, "The token is missing or wrong.");
  }

  const [resource, id, ...rest] = segments;

  if (resource === "files" && id !== undefined) {
    return storeFile(exchange, [id, ...rest]);
  }

  if (resource !== "artifacts" || rest.length > 0) {
    return plain(404, "Not found.");
  }

  if (id === undefined) {
    return exchange.request.method === "GET"
      ? listArtifacts(exchange)
      : plain(405, "Method not allowed.");
  }

  return ID.test(id) ? artifactApi(exchange, id) : plain(400, "The artifact ID is not valid.");
}

function viewHeaders(object: StoredBody): Headers {
  const type = object.httpMetadata?.contentType ?? "application/octet-stream";
  const headers = new Headers({
    "access-control-allow-origin": "*",
    "cache-control": "private, no-cache",
    "content-type": type,
    etag: object.httpEtag,
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex",
  });

  if (type !== "application/pdf") {
    headers.set("content-security-policy", SANDBOX);
  }

  return headers;
}

async function sendFile({ bucket, request }: Exchange, key: string): Promise<Response> {
  const object = await bucket.get(key);

  if (object === null) {
    return notFound();
  }

  const headers = viewHeaders(object);
  const unchanged = request.headers.get("if-none-match")?.replace(/^W\//u, "") === object.httpEtag;

  if (unchanged || request.method === "HEAD") {
    await object.body.cancel();

    return new Response(null, { status: unchanged ? 304 : 200, headers });
  }

  return new Response(object.body, { headers });
}

async function view(
  exchange: Exchange,
  id: string,
  version: string | undefined,
  segments: ReadonlyArray<string>,
): Promise<Response> {
  if (!ID.test(id) || (version !== undefined && !VERSION.test(version))) {
    return notFound();
  }

  if (segments.length === 0) {
    const { pathname } = new URL(exchange.request.url);

    return new Response(null, { status: 308, headers: { location: `${pathname}/` } });
  }

  const { live } = await readReleases(exchange.bucket, id, exchange.now);
  const release =
    version === undefined
      ? live.at(-1)
      : live.find((candidate) => candidate.version === Number(version));
  const path = decodeSegments(segments);

  if (release === undefined || path === undefined) {
    return notFound();
  }

  const file = path.endsWith("/") ? `${path}index.html` : path;

  return sendFile(
    exchange,
    `${FILES_PREFIX}${id}/${release.upload}/${path === "" ? release.entry : file}`,
  );
}

export async function handle(
  request: Request,
  environment: Environment,
  now: number,
): Promise<Response> {
  const exchange: Exchange = { request, bucket: environment.BUCKET, now };
  const [, area, id = "", ...rest] = new URL(request.url).pathname.split("/");

  if (area === "api") {
    return api(exchange, environment.TOKEN_SHA256, id === "" ? rest : [id, ...rest]);
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return plain(405, "Method not allowed.");
  }

  if (area === "a") {
    return view(exchange, id, undefined, rest);
  }

  if (area === "v") {
    const [version = "", ...path] = rest;

    return view(exchange, id, version, path);
  }

  return notFound();
}
