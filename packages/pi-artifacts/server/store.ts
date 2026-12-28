import { randomBytes } from "node:crypto";
import { Schema } from "effect";
import { INDEX_FILES } from "../entry.ts";
import type { Blobs, SignedUpload } from "./blobs.ts";
import {
  DEFAULTS_KEY,
  STORAGE_KEY,
  artifactKey,
  manifestKey,
  uploadKey,
  uploadPrefix,
  versionKey,
} from "./keys.ts";
import {
  ArtifactError,
  DAY_MS,
  MAX_BYTES,
  MAX_FILES,
  decodeArtifact,
  decodeDefaults,
  decodeManifest,
  decodeUpload,
  decodeVersion,
  requireAdmin,
} from "./model.ts";
import type {
  Artifact,
  Changes,
  Defaults,
  Principal,
  PublishRequest,
  Scope,
  StoredFile,
  Upload,
  Version,
} from "./model.ts";
import type { Table, Values } from "./table.ts";

const ID_BYTES = 16;
const PAGE = 100;
const MAX_MANIFEST_BYTES = 300_000;

const decodeStorage = Schema.decodeUnknownSync(Schema.Struct({ bytes: Schema.Int }));

export type Store = ReturnType<typeof openStore>;

export type StoreOptions = {
  readonly table: Table;
  readonly blobs: Blobs;
  readonly now: () => number;
  readonly storageLimit: number;
};

export type StartedUpload = {
  readonly uploadId: string;
  readonly artifactId: string;
  readonly uploads: ReadonlyArray<SignedUpload>;
};

export type Receipt = { readonly artifactId: string; readonly version: number };

export type ListRequest = {
  readonly search?: string;
  readonly scope?: Scope;
  readonly cursor?: string | undefined;
};

export type ArtifactPage = {
  readonly artifacts: ReadonlyArray<Artifact>;
  readonly cursor: string | undefined;
};

function newId(): string {
  return randomBytes(ID_BYTES).toString("base64url");
}

function totalBytes(files: ReadonlyArray<{ readonly bytes: number }>): number {
  let total = 0;

  for (const { bytes } of files) {
    total += bytes;
  }

  return total;
}

function canView(principal: Principal, artifact: Artifact): boolean {
  return (
    principal.role === "admin" ||
    artifact.owner === principal.id ||
    artifact.visibility === "organization"
  );
}

function isInScope(principal: Principal, artifact: Artifact, scope: Scope): boolean {
  if (scope === "private") {
    return artifact.visibility === "private";
  }

  return (
    artifact.owner === principal.id || (scope === "all" && artifact.visibility === "organization")
  );
}

function notFound(): ArtifactError {
  return new ArtifactError("not-found", "This artifact does not exist, or it has expired.");
}

function placeFiles(
  files: PublishRequest["files"],
  base: ReadonlyArray<StoredFile>,
  prefix: string,
): ReadonlyArray<StoredFile> {
  if (new Set(files.map(({ path }) => path)).size < files.length) {
    throw new ArtifactError("invalid", "Two files have the same path.");
  }

  const stored = new Map(base.map((file) => [`${file.sha256}:${file.bytes}`, file.key]));

  return files.map((file, index) => ({
    ...file,
    key: stored.get(`${file.sha256}:${file.bytes}`) ?? `${prefix}${index}`,
  }));
}

function applyUpload(
  upload: Pick<Upload, "entry" | "files" | "remove" | "replaceAll">,
  current: ReadonlyArray<StoredFile>,
) {
  const gone = new Set([...upload.remove, ...upload.files.map(({ path }) => path)]);
  const kept = upload.replaceAll ? [] : current.filter(({ path }) => !gone.has(path));
  const files = [...kept, ...upload.files];
  const paths = new Set(files.map(({ path }) => path));
  const entry = [...INDEX_FILES, upload.entry].find((path) => paths.has(path));

  if (entry === undefined) {
    throw new ArtifactError(
      "invalid",
      "A version needs a page to open first, such as index.html or index.md.",
    );
  }

  if (
    files.length > MAX_FILES ||
    totalBytes(files) > MAX_BYTES ||
    Buffer.byteLength(JSON.stringify(files)) > MAX_MANIFEST_BYTES
  ) {
    throw new ArtifactError("invalid", "The artifact has too many files, or they are too large.");
  }

  return { entry, files };
}

export function openStore({ blobs, now, storageLimit, table }: StoreOptions) {
  const readUpload = async (id: string) => table.read(uploadKey(id), decodeUpload);

  const readFiles = async (id: string, version: number): Promise<ReadonlyArray<StoredFile>> => {
    const manifest = await table.read(manifestKey(id, version), decodeManifest);

    if (manifest === undefined) {
      throw notFound();
    }

    return manifest.files;
  };

  const isVisible = (principal: Principal, artifact: Artifact): boolean =>
    artifact.state === "live" && now() < artifact.expiresAt && canView(principal, artifact);

  const read = async (principal: Principal, id: string): Promise<Artifact> => {
    const artifact = await table.read(artifactKey(id), decodeArtifact);

    if (artifact === undefined || !isVisible(principal, artifact)) {
      throw notFound();
    }

    return artifact;
  };

  const readManaged = async (principal: Principal, id: string): Promise<Artifact> => {
    const artifact = await read(principal, id);

    if (principal.role !== "admin" && artifact.owner !== principal.id) {
      throw new ArtifactError("forbidden", "Only the owner or an admin can do this.");
    }

    return artifact;
  };

  const start = async (principal: Principal, request: PublishRequest): Promise<StartedUpload> => {
    const { entry, notes, target } = request;
    const current = "artifactId" in target ? await read(principal, target.artifactId) : undefined;
    const base = current === undefined ? [] : await readFiles(current.id, current.version);
    const artifactId = current?.id ?? newId();
    const uploadId = newId();
    const prefix = uploadPrefix(artifactId, uploadId);
    const files = placeFiles(request.files, base, prefix);
    const { remove, replaceAll } =
      "artifactId" in target ? target : { remove: [], replaceAll: true };
    applyUpload({ entry, files, remove, replaceAll }, base);
    const added = files.filter(({ key }) => key.startsWith(prefix));
    const newBytes = totalBytes(added);
    const reserved = await table.transact([
      table.change(STORAGE_KEY, {
        add: { bytes: newBytes },
        when: "attribute_not_exists(#bytes) OR #bytes <= :room",
        values: { room: storageLimit - newBytes },
      }),
      table.create(uploadKey(uploadId), {
        kind: "upload",
        id: uploadId,
        artifactId,
        publisher: principal.id,
        state: "open",
        newBytes,
        updatedAt: now(),
        entry,
        notes,
        files,
        remove,
        replaceAll,
        ...("artifactId" in target ? null : { settings: target }),
      }),
    ]);

    if (!reserved) {
      throw new ArtifactError("full", "Artifact storage is full. Delete some, or ask an admin.");
    }

    return {
      uploadId,
      artifactId,
      uploads: await Promise.all(added.map(async (file) => blobs.signUpload(file))),
    };
  };

  const checkUploaded = async ({ artifactId, files, id }: Upload): Promise<void> => {
    const prefix = uploadPrefix(artifactId, id);
    const sizes = await blobs.readSizes(prefix);
    const missing = files.filter(
      ({ bytes, key }) => key.startsWith(prefix) && sizes.get(key) !== bytes,
    );

    if (missing.length > 0) {
      throw new ArtifactError("invalid", `${missing.length} files have not been uploaded.`);
    }
  };

  const prepare = async (principal: Principal, upload: Upload) => {
    const { artifactId, newBytes, settings } = upload;
    const time = now();

    if (settings !== undefined) {
      return {
        ...applyUpload(upload, []),
        version: 1,
        write: table.create(artifactKey(artifactId), {
          ...settings,
          kind: "artifact",
          id: artifactId,
          owner: principal.id,
          state: "live",
          version: 1,
          storedBytes: newBytes,
          createdAt: time,
          updatedAt: time,
          expiresAt: time + settings.lifetimeDays * DAY_MS,
        }),
      };
    }

    const { lifetimeDays, owner, version, visibility } = await read(principal, artifactId);

    return {
      ...applyUpload(upload, await readFiles(artifactId, version)),
      version: version + 1,
      write: table.change(artifactKey(artifactId), {
        set: {
          version: version + 1,
          updatedAt: time,
          expiresAt: time + lifetimeDays * DAY_MS,
        },
        add: { storedBytes: newBytes },
        when: "#state = :live AND #version = :latest AND #expiresAt > :now AND #owner = :owner AND #visibility = :visibility AND #lifetimeDays = :lifetimeDays",
        values: { live: "live", latest: version, now: time, owner, visibility, lifetimeDays },
      }),
    };
  };

  const commit = async (principal: Principal, uploadId: string): Promise<Receipt> => {
    const upload = await readUpload(uploadId);

    if (upload === undefined || upload.publisher !== principal.id) {
      throw new ArtifactError("not-found", "This upload does not exist, or it has expired.");
    }

    const { artifactId, notes } = upload;

    if (upload.version !== undefined) {
      return { artifactId, version: upload.version };
    }

    await checkUploaded(upload);
    const { entry, files, version, write } = await prepare(principal, upload);
    const committed = await table.transact([
      write,
      table.create(versionKey(artifactId, version), {
        number: version,
        publisher: principal.id,
        publishedAt: now(),
        entry,
        notes,
        files: files.length,
        bytes: totalBytes(files),
      }),
      table.create(manifestKey(artifactId, version), { files }),
      table.change(uploadKey(uploadId), {
        set: { state: "committed", version },
        when: "#state = :open",
        values: { open: "open" },
      }),
    ]);

    if (committed) {
      return { artifactId, version };
    }

    const latest = await readUpload(uploadId);

    if (latest?.version === undefined) {
      throw new ArtifactError("conflict", "The artifact changed while you published. Try again.");
    }

    return { artifactId, version: latest.version };
  };

  const list = async (principal: Principal, request: ListRequest): Promise<ArtifactPage> => {
    const { cursor, scope = "all", search = "" } = request;

    if (scope === "private") {
      requireAdmin(principal);
    }

    const page = await table.readPage("artifact", PAGE, cursor);
    const wanted = search.toLowerCase();
    const artifacts = page.items
      .map((item) => decodeArtifact(item))
      .filter(
        (artifact) =>
          isVisible(principal, artifact) &&
          isInScope(principal, artifact, scope) &&
          (artifact.id === search || artifact.title.toLowerCase().includes(wanted)),
      );

    return artifacts.length === 0 && page.cursor !== undefined
      ? list(principal, { ...request, cursor: page.cursor })
      : { artifacts, cursor: page.cursor };
  };

  const readManifest = async (principal: Principal, id: string, version?: number) => {
    const artifact = await read(principal, id);

    return readFiles(id, version ?? artifact.version);
  };

  const changeLive = async (artifact: Artifact, set: Values) => {
    const changed = await table.transact([
      table.change(artifactKey(artifact.id), {
        set,
        when: "#state = :live AND #owner = :owner",
        values: { live: "live", owner: artifact.owner },
      }),
    ]);

    if (!changed) {
      throw new ArtifactError("conflict", "The artifact changed at the same time. Try again.");
    }
  };

  return {
    start,
    commit,
    list,
    read,

    readVersions: async (principal: Principal, id: string): Promise<ReadonlyArray<Version>> => {
      const { version } = await read(principal, id);
      const versions = await table.readChildren(artifactKey(id).pk, "V#");

      return versions
        .map((item) => decodeVersion(item))
        .filter((candidate) => candidate.number <= version);
    },

    readVersion: async (principal: Principal, id: string, number?: number) => {
      const artifact = await read(principal, id);
      const version = await table.read(versionKey(id, number ?? artifact.version), decodeVersion);

      if (version === undefined) {
        throw notFound();
      }

      return { artifact, version };
    },

    readManifest,

    openDownloads: async (principal: Principal, id: string, version?: number) => {
      const files = await readManifest(principal, id, version);

      return Promise.all(
        files.map(async ({ bytes, key, path, sha256 }) => ({
          path,
          bytes,
          sha256,
          url: await blobs.signDownload(key),
        })),
      );
    },

    change: async (principal: Principal, id: string, changes: Changes): Promise<Artifact> => {
      const artifact = await readManaged(principal, id);
      const { allowedHosts, lifetimeDays, visibility } = changes;

      if (allowedHosts !== undefined && principal.role !== "admin") {
        throw new ArtifactError("forbidden", "Only an admin can allow outside hosts.");
      }

      if (visibility !== undefined && artifact.owner !== principal.id) {
        throw new ArtifactError("forbidden", "Only the owner can change who sees this.");
      }

      const set = {
        ...changes,
        ...(lifetimeDays === undefined ? null : { expiresAt: now() + lifetimeDays * DAY_MS }),
      };

      if (Object.keys(set).length === 0) {
        throw new ArtifactError("invalid", "There is nothing to change.");
      }

      await changeLive(artifact, set);

      return { ...artifact, ...set };
    },

    transfer: async (principal: Principal, id: string, owner: string): Promise<void> => {
      const artifact = await read(principal, id);
      requireAdmin(principal);
      await changeLive(artifact, { owner });
    },

    readDefaults: async (): Promise<Defaults> => {
      const defaults = await table.read(DEFAULTS_KEY, decodeDefaults);

      return defaults ?? { visibility: "private", lifetimeDays: 30 };
    },

    setDefaults: async (principal: Principal, defaults: Defaults): Promise<void> => {
      requireAdmin(principal);
      await table.transact([table.change(DEFAULTS_KEY, { set: defaults })]);
    },

    readStorage: async (principal: Principal) => {
      requireAdmin(principal);
      const used = await table.read(STORAGE_KEY, decodeStorage);

      return { bytes: used?.bytes ?? 0, limit: storageLimit };
    },

    remove: async (principal: Principal, id: string): Promise<void> => {
      const artifact = await readManaged(principal, id);
      await changeLive(artifact, { state: "deleting", deletedAt: now() });
    },
  };
}
