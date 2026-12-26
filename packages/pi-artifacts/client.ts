import { randomBytes } from "node:crypto";
import { Effect, Schema } from "effect";
import type { Bundle, BundleFile } from "./bundle.ts";
import type { Config } from "./config.ts";
import type { Draft } from "./worker/handler.ts";

const UPLOADS_AT_ONCE = 6;
const REQUEST_TIMEOUT_MS = 60_000;
const ID_BYTES = 16;
const TITLE_LIMIT = /^.{0,200}/su;

const Artifact = Schema.Struct({
  id: Schema.String,
  version: Schema.Number,
  title: Schema.String,
  files: Schema.Number,
  bytes: Schema.Number,
  publishedAt: Schema.String,
  expiresAt: Schema.String,
});

export type Artifact = typeof Artifact.Type;

const decodeArtifact = Schema.decodeUnknownSync(Artifact);
const decodeList = Schema.decodeUnknownSync(Schema.Struct({ artifacts: Schema.Array(Artifact) }));
const decodeVersions = Schema.decodeUnknownSync(
  Schema.Struct({ versions: Schema.Array(Artifact) }),
);
const decodeStored = Schema.decodeUnknownSync(Schema.Struct({ stored: Schema.String }));
const decodeDeleted = Schema.decodeUnknownSync(Schema.Struct({ deleted: Schema.String }));

type Send = {
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly body?: Uint8Array<ArrayBuffer> | string;
  readonly type?: string;
};

export type ArtifactsClient = ReturnType<typeof createClient>;

function failure(status: number, detail: string): Error {
  return status === 401
    ? new Error("The artifacts Worker rejected the token. Ask the user to run /artifacts setup.")
    : new Error(`The artifacts Worker answered ${status}: ${detail.trim().slice(0, 300)}`);
}

function shorten(title: string): string {
  return TITLE_LIMIT.exec(title.toWellFormed())?.[0] ?? "";
}

export function createClient({ url, token }: Config) {
  const send = async <T>(
    path: string,
    options: Send,
    decode: (value: unknown) => T,
    signal?: AbortSignal,
  ): Promise<T> => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await fetch(`${url}/api/${path}`, {
      method: options.method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": options.type ?? "application/json",
        "user-agent": "pi-artifacts",
      },
      redirect: "error",
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      ...(options.body === undefined ? null : { body: options.body }),
    });

    if (!response.ok) {
      throw failure(response.status, await response.text());
    }

    return decode(await response.json());
  };

  const versions = async (id: string, signal?: AbortSignal): Promise<ReadonlyArray<Artifact>> => {
    const found = await send(`artifacts/${id}`, { method: "GET" }, decodeVersions, signal);

    return found.versions;
  };

  const upload = async (base: string, file: BundleFile, signal: AbortSignal): Promise<void> => {
    const path = file.path.split("/").map((segment) => encodeURIComponent(segment));
    await send(
      `files/${base}/${path.join("/")}`,
      { method: "PUT", body: file.bytes, type: file.type },
      decodeStored,
      signal,
    );
  };

  return {
    versions,
    list: async (signal?: AbortSignal): Promise<ReadonlyArray<Artifact>> => {
      const found = await send("artifacts", { method: "GET" }, decodeList, signal);

      return found.artifacts;
    },
    remove: async (id: string, signal?: AbortSignal): Promise<void> => {
      await send(`artifacts/${id}`, { method: "DELETE" }, decodeDeleted, signal);
    },
    publish: async (
      content: Bundle,
      options: { readonly id?: string | undefined; readonly title?: string | undefined },
      signal?: AbortSignal,
    ): Promise<Artifact> => {
      const [current] = options.id === undefined ? [] : await versions(options.id, signal);
      const id = options.id ?? randomBytes(ID_BYTES).toString("base64url");
      const draft: Draft = {
        upload: randomBytes(ID_BYTES).toString("base64url"),
        title: shorten(options.title ?? current?.title ?? content.title),
        entry: content.entry,
        files: content.files.length,
        bytes: content.bytes,
      };
      await Effect.runPromise(
        Effect.forEach(
          content.files,
          (file) =>
            Effect.tryPromise({
              try: async (stop) => upload(`${id}/${draft.upload}`, file, stop),
              catch: (error) => error,
            }),
          { concurrency: UPLOADS_AT_ONCE, discard: true },
        ),
        signal === undefined ? {} : { signal },
      );

      return send(
        `artifacts/${id}`,
        { method: options.id === undefined ? "POST" : "PUT", body: JSON.stringify(draft) },
        decodeArtifact,
        signal,
      );
    },
  };
}
