import { Schema } from "effect";

export const MAX_FILES = 500;
export const MAX_BYTES = 50 * 1024 * 1024;
export const DAY_MS = 86_400_000;

const Id = Schema.String.check(Schema.isPattern(/^[\w-]{22}$/u));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Path = Schema.String.check(
  Schema.isMaxLength(400),
  Schema.isPattern(/^(?!.*(?:^|\/)(?:[./]|$))[^\\\p{Cc}]+$/su),
);
const Title = Schema.String.check(Schema.isPattern(/^(?=.*\S)[^\p{Cc}\p{Bidi_Control}]{1,200}$/su));
const Lifetime = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 }));
const Visibility = Schema.Literals(["private", "organization"]);
const Hosts = Schema.Array(
  Schema.String.check(
    Schema.isPattern(/^(?=.{4,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/u),
  ),
).check(Schema.isMaxLength(10));

const fileFields = {
  path: Path,
  type: Schema.String.check(Schema.isPattern(/^[\w.+-]+\/[\w.+-]+(?:; charset=utf-8)?$/u)),
  bytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_BYTES })),
  sha256: Schema.String.check(Schema.isPattern(/^[A-Za-z\d+/]{43}=$/u)),
};
const versionFields = {
  entry: Path,
  notes: Schema.String.check(Schema.isMaxLength(2000)),
};
const settingsFields = { title: Title, visibility: Visibility, lifetimeDays: Lifetime };

const overlayFields = {
  remove: Schema.Array(Path).check(Schema.isMaxLength(MAX_FILES)),
  replaceAll: Schema.Boolean,
};

const PublishRequest = Schema.Struct({
  ...versionFields,
  target: Schema.Union([
    Schema.Struct({ artifactId: Id, ...overlayFields }),
    Schema.Struct(settingsFields),
  ]),
  files: Schema.Array(Schema.Struct(fileFields)).check(Schema.isMaxLength(MAX_FILES)),
});

const Scope = Schema.Literals(["all", "mine", "private"]);

const Defaults = Schema.Struct({ visibility: Visibility, lifetimeDays: Lifetime });

const Changes = Schema.Struct({
  title: Schema.optionalKey(Title),
  visibility: Schema.optionalKey(Visibility),
  lifetimeDays: Schema.optionalKey(Lifetime),
  allowedHosts: Schema.optionalKey(Hosts),
});

const StoredFile = Schema.Struct({ ...fileFields, key: Schema.String });

const Artifact = Schema.Struct({
  ...settingsFields,
  id: Id,
  owner: Schema.String,
  state: Schema.Literals(["live", "deleting"]),
  version: Count,
  storedBytes: Count,
  createdAt: Count,
  updatedAt: Count,
  expiresAt: Count,
  deletedAt: Schema.optionalKey(Count),
  allowedHosts: Schema.optionalKey(Hosts),
});

const Version = Schema.Struct({
  ...versionFields,
  number: Count,
  publisher: Schema.String,
  publishedAt: Count,
  files: Count,
  bytes: Count,
});

const Upload = Schema.Struct({
  ...versionFields,
  id: Id,
  artifactId: Id,
  publisher: Schema.String,
  state: Schema.Literals(["open", "committed", "abandoned"]),
  ...overlayFields,
  version: Schema.optionalKey(Count),
  newBytes: Count,
  updatedAt: Count,
  settings: Schema.optionalKey(Schema.Struct(settingsFields)),
  files: Schema.Array(StoredFile),
});

export type Principal = { readonly id: string; readonly role: "admin" | "member" };
export type PublishRequest = typeof PublishRequest.Type;
export type Changes = typeof Changes.Type;
export type Scope = typeof Scope.Type;
export type Defaults = typeof Defaults.Type;
export type StoredFile = typeof StoredFile.Type;
export type Artifact = typeof Artifact.Type;
export type Version = typeof Version.Type;
export type Upload = typeof Upload.Type;

export const decodePublishRequest = Schema.decodeUnknownSync(PublishRequest);
export const decodeChanges = Schema.decodeUnknownSync(Changes);
export const decodeScope = Schema.decodeUnknownSync(Scope);
export const decodeDefaults = Schema.decodeUnknownSync(Defaults);
export const decodeArtifact = Schema.decodeUnknownSync(Artifact);
export const decodeVersion = Schema.decodeUnknownSync(Version);
export const decodeUpload = Schema.decodeUnknownSync(Upload);
export const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({ files: Schema.Array(StoredFile) }),
);

export type Problem = "invalid" | "not-found" | "forbidden" | "conflict" | "full";

export class ArtifactError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem, message: string) {
    super(message);
    this.name = "ArtifactError";
    this.problem = problem;
  }
}

export function parse<T>(decode: (value: unknown) => T, value: unknown): T {
  try {
    return decode(value);
  } catch (error) {
    throw new ArtifactError("invalid", error instanceof Error ? error.message : "Not valid.");
  }
}

export function requireAdmin(principal: Principal): void {
  if (principal.role !== "admin") {
    throw new ArtifactError("forbidden", "Only an admin can do this.");
  }
}
