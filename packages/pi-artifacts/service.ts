import { createHash } from "node:crypto";
import { Effect, Option, Schedule, Schema } from "effect";

const TRANSFERS_AT_ONCE = 6;
const REQUEST_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS = 300_000;
const RETRIES = 3;
const ALREADY_STORED = 412;

const Artifact = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  owner: Schema.String,
  visibility: Schema.Literals(["private", "organization"]),
  version: Schema.Int,
  lifetimeDays: Schema.Int,
  expiresAt: Schema.Int,
});
const Version = Schema.Struct({
  number: Schema.Int,
  publisher: Schema.String,
  publishedAt: Schema.Int,
  entry: Schema.String,
  notes: Schema.String,
  files: Schema.Int,
  bytes: Schema.Int,
});
const decodeArtifact = Schema.decodeUnknownSync(Artifact);
const decodeDefaults = Schema.decodeUnknownSync(
  Schema.Struct({
    visibility: Schema.Literals(["private", "organization"]),
    lifetimeDays: Schema.Int,
  }),
);
const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({ artifacts: Schema.Array(Artifact), cursor: Schema.optionalKey(Schema.String) }),
);
const decodeVersions = Schema.decodeUnknownSync(Schema.Struct({ versions: Schema.Array(Version) }));
const decodeDeleted = Schema.decodeUnknownSync(Schema.Struct({ deleted: Schema.String }));
const decodeReceipt = Schema.decodeUnknownSync(
  Schema.Struct({ artifactId: Schema.String, version: Schema.Int }),
);
const decodeStarted = Schema.decodeUnknownSync(
  Schema.Struct({
    uploadId: Schema.String,
    uploads: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        url: Schema.String,
        headers: Schema.Record(Schema.String, Schema.String),
      }),
    ),
  }),
);
const Download = Schema.Struct({
  path: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
  url: Schema.String,
});
const decodePaths = Schema.decodeUnknownSync(Schema.Struct({ paths: Schema.Array(Schema.String) }));
const decodeDownloads = Schema.decodeUnknownSync(Schema.Struct({ files: Schema.Array(Download) }));
const decodePerson = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

export type Artifact = typeof Artifact.Type;
export type Version = typeof Version.Type;
export type Settings = Pick<Artifact, "title" | "visibility" | "lifetimeDays">;

export type PublishFile = {
  readonly path: string;
  readonly type: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
};

export type Publication = {
  readonly target:
    | Settings
    | {
        readonly artifactId: string;
        readonly keepOtherFiles: boolean;
        readonly baseVersion?: number;
      };
  readonly entry: string;
  readonly notes: string;
  readonly files: ReadonlyArray<PublishFile>;
};

export type ListOptions = {
  readonly search?: string;
  readonly scope?: "all" | "mine" | "private";
};

type Send = {
  readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  readonly body?: object;
  readonly signal?: AbortSignal | undefined;
};

export type Service = ReturnType<typeof openService>;

class SignInRequired extends Error {
  constructor() {
    super("The artifacts sign-in has ended.");
    this.name = "SignInRequired";
  }
}

class TemporaryFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemporaryFailure";
  }
}

function withTimeout(signal: AbortSignal | undefined, milliseconds: number): AbortSignal {
  const timeout = AbortSignal.timeout(milliseconds);

  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

function failure(status: number, body: string): Error {
  const problem = Option.getOrUndefined(decodeProblem(body))?.error;
  const message = problem ?? `The artifacts service answered ${status}.`;

  if (status === 401) {
    return new SignInRequired();
  }

  return status === 429 || status === 500 || (status > 501 && status < 505)
    ? new TemporaryFailure(message)
    : new Error(message);
}

function isTemporary(error: unknown): boolean {
  return error instanceof Error && ["TemporaryFailure", "TypeError"].includes(error.name);
}

async function retrying<T>(
  attempt: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  return Effect.runPromise(
    Effect.tryPromise({ try: attempt, catch: (error) => error }).pipe(
      Effect.retry({
        while: (error) => isTemporary(error),
        schedule: Schedule.exponential("200 millis").pipe(Schedule.jittered),
        times: RETRIES,
      }),
    ),
    signal === undefined ? {} : { signal },
  );
}

async function inParallel<Item, Result>(
  items: ReadonlyArray<Item>,
  run: (item: Item, stop: AbortSignal) => Promise<Result>,
  signal: AbortSignal | undefined,
): Promise<ReadonlyArray<Result>> {
  return Effect.runPromise(
    Effect.forEach(
      items,
      (item) =>
        Effect.tryPromise({ try: async (stop) => run(item, stop), catch: (error) => error }),
      { concurrency: TRANSFERS_AT_ONCE },
    ),
    signal === undefined ? {} : { signal },
  );
}

function storageFailure(status: number): Error {
  return status >= 500
    ? new TemporaryFailure(`Storage answered ${status}.`)
    : new Error(`Storage refused a file with status ${status}.`);
}

async function fetchFile({ bytes, path, sha256, url }: typeof Download.Type, signal: AbortSignal) {
  const response = await fetch(url, {
    redirect: "error",
    signal: withTimeout(signal, TRANSFER_TIMEOUT_MS),
  });

  if (!response.ok) {
    await response.body?.cancel();
    throw storageFailure(response.status);
  }

  const content = new Uint8Array(await response.arrayBuffer());
  const digest = createHash("sha256").update(content).digest("base64");

  if (content.byteLength !== bytes || digest !== sha256) {
    throw new Error(`${JSON.stringify(path)} didn't arrive intact. Try again.`);
  }

  return { path, bytes: content };
}

async function sendFile(
  url: string,
  headers: Readonly<Record<string, string>>,
  bytes: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
): Promise<void> {
  const response = await fetch(url, {
    method: "PUT",
    headers,
    body: bytes,
    redirect: "error",
    signal: withTimeout(signal, TRANSFER_TIMEOUT_MS),
  });
  await response.body?.cancel();

  if (response.ok || response.status === ALREADY_STORED) {
    return;
  }

  throw storageFailure(response.status);
}

export function openService(url: string, token: string) {
  const send = async <T>(
    path: string,
    { body, method, signal }: Send,
    decode: (value: unknown) => T,
  ): Promise<T> => {
    const response = await fetch(`${url}/api/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      redirect: "error",
      signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      ...(body === undefined ? null : { body: JSON.stringify(body) }),
    });

    if (!response.ok) {
      throw failure(response.status, await response.text());
    }

    return decode(await response.json());
  };

  return {
    isSignedIn: async (signal?: AbortSignal): Promise<boolean> => {
      try {
        await send("me", { method: "GET", signal }, decodePerson);

        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "SignInRequired") {
          return false;
        }

        throw error;
      }
    },

    list: async ({ scope = "all", search = "" }: ListOptions, signal?: AbortSignal) =>
      send(
        `artifacts?${new URLSearchParams({ search, scope }).toString()}`,
        { method: "GET", signal },
        decodePage,
      ),

    readDefaults: async (signal?: AbortSignal) =>
      send("defaults", { method: "GET", signal }, decodeDefaults),

    read: async (id: string, signal?: AbortSignal): Promise<Artifact> =>
      send(`artifacts/${id}`, { method: "GET", signal }, decodeArtifact),

    readVersions: async (id: string, signal?: AbortSignal): Promise<ReadonlyArray<Version>> => {
      const { versions } = await send(
        `artifacts/${id}/versions`,
        { method: "GET", signal },
        decodeVersions,
      );

      return versions;
    },

    readPaths: async (
      id: string,
      version: number,
      signal?: AbortSignal,
    ): Promise<ReadonlyArray<string>> => {
      const { paths } = await send(
        `artifacts/${id}/files?version=${version}`,
        { method: "GET", signal },
        decodePaths,
      );

      return paths;
    },

    download: async (id: string, version: number, signal?: AbortSignal) => {
      const { files } = await send(
        `artifacts/${id}/downloads?version=${version}`,
        { method: "GET", signal },
        decodeDownloads,
      );

      return inParallel(
        files,
        async (file, stop) => retrying(async (attempt) => fetchFile(file, attempt), stop),
        signal,
      );
    },

    change: async (
      id: string,
      changes: Partial<Settings>,
      signal?: AbortSignal,
    ): Promise<Artifact> =>
      send(`artifacts/${id}`, { method: "PATCH", body: changes, signal }, decodeArtifact),

    remove: async (id: string, signal?: AbortSignal): Promise<void> => {
      await send(`artifacts/${id}`, { method: "DELETE", signal }, decodeDeleted);
    },

    publish: async (publication: Publication, signal?: AbortSignal) => {
      const files = new Map(publication.files.map((file) => [file.path, file]));
      const { uploadId, uploads } = await send(
        "uploads",
        {
          method: "POST",
          signal,
          body: {
            ...publication,
            files: publication.files.map(({ bytes, path, type }) => ({
              path,
              type,
              bytes: bytes.byteLength,
              sha256: createHash("sha256").update(bytes).digest("base64"),
            })),
          },
        },
        decodeStarted,
      );
      await inParallel(
        uploads,
        async ({ headers, path, url: target }, stop) => {
          const file = files.get(path);

          if (file === undefined) {
            throw new Error("The artifacts service asked for a file that isn't included.");
          }

          await retrying(async (attempt) => sendFile(target, headers, file.bytes, attempt), stop);
        },
        signal,
      );

      return retrying(
        async (attempt) =>
          send(`uploads/${uploadId}/commit`, { method: "POST", signal: attempt }, decodeReceipt),
        signal,
      );
    },
  };
}
