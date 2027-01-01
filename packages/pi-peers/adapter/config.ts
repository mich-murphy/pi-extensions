import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Option, Schema } from "effect";
import { errnoCode } from "../../shared/errno.ts";
import { stateLocations } from "./locations.ts";

function hasControls(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;

    if (code <= 31 || (code >= 127 && code <= 159)) {
      return true;
    }
  }

  return false;
}

export const SOCKET_PATH_MAX_BYTES = 100;

export function isSocketPath(value: string): boolean {
  return (
    isAbsolute(value) &&
    Buffer.byteLength(value) <= SOCKET_PATH_MAX_BYTES &&
    !hasControls(value) &&
    !/\/\.{0,2}$/u.test(value)
  );
}

const bidiControl = /\p{Bidi_Control}/u;

export function isLabel(value: string): boolean {
  return (
    value.length > 0 &&
    value.isWellFormed() &&
    Buffer.byteLength(value) <= 128 &&
    !hasControls(value) &&
    !bidiControl.test(value) &&
    plainText(value).length > 0
  );
}

const scope = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u));
const machine = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u));
const policySchema = Schema.Struct({
  machineId: machine,
  scopeId: scope,
  permissions: Schema.Array(Schema.Literals(["discover", "push"])),
});

const configuration = Schema.Struct({
  machineId: machine,
  socketPath: Schema.String.check(Schema.makeFilter(isSocketPath)),
  scopeIds: Schema.Array(scope).check(
    Schema.makeFilter<ReadonlyArray<string>>(
      (items) => items.length >= 1 && items.length <= 4 && new Set(items).size === items.length,
    ),
  ),
  label: Schema.String.check(Schema.makeFilter(isLabel)),
  policies: Schema.Array(policySchema).check(
    Schema.makeFilter<ReadonlyArray<unknown>>((items) => items.length <= 256),
  ),
  shareBranch: Schema.optionalKey(Schema.Boolean),
  maxWaitSeconds: Schema.optionalKey(
    Schema.Number.check(
      Schema.makeFilter<number>((value) => Number.isInteger(value) && value >= 1 && value <= 300),
    ),
  ),
});

export type Configuration = typeof configuration.Type;

export const configurationKeys: ReadonlyArray<string> = Object.keys(configuration.fields);

export type Permission = Configuration["policies"][number]["permissions"][number];

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));
const isRetiredPermission = Schema.is(Schema.Literals(["read", "interest"]));

function withoutRetired(
  policy: Schema.Json,
  checkDiscarded?: (policy: Schema.Json) => void,
): Array<Schema.Json> {
  const fields = Option.getOrUndefined(decodeJsonObject(policy));

  if (fields === undefined) {
    return [policy];
  }

  const listed = fields.permissions;

  if (!isJsonArray(listed)) {
    return [policy];
  }

  const kept = listed.filter((item) => !isRetiredPermission(item));

  const normalized = Object.fromEntries([...Object.entries(fields), ["permissions", kept]]);

  if (kept.length === 0 && listed.length > 0) {
    checkDiscarded?.(normalized);
    return [];
  }

  return [normalized];
}

function stripRetiredPermissions(
  value: Schema.Json,
  checkDiscarded?: (policy: Schema.Json) => void,
): Schema.Json {
  const fields = Option.getOrUndefined(decodeJsonObject(value));
  const policies = fields?.policies;

  if (fields === undefined || !isJsonArray(policies)) {
    return value;
  }

  return Object.fromEntries([
    ...Object.entries(fields),
    ["policies", policies.flatMap((policy) => withoutRetired(policy, checkDiscarded))],
  ]);
}

export function dropRetiredPermissions(value: Schema.Json): Schema.Json {
  return stripRetiredPermissions(value);
}

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

export function parseConfigurationJson(bytes: Buffer): Schema.Json {
  return decodeJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
}
const decodePolicy = Schema.decodeUnknownSync(policySchema, { onExcessProperty: "error" });

export function decodeConfiguration(value: Schema.Json): Configuration {
  return Schema.decodeUnknownSync(configuration, { onExcessProperty: "error" })(
    stripRetiredPermissions(value, decodePolicy),
  );
}

export async function loadConfiguration(agentDir: string): Promise<Configuration | undefined> {
  let bytes: Buffer;

  try {
    bytes = await readFile(stateLocations(agentDir).active.config);

    if (bytes.length > 32_768) {
      throw new Error("pi-peers.json is too large");
    }
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw new Error("Peers configuration could not be loaded", { cause: error });
  }

  try {
    return decodeConfiguration(parseConfigurationJson(bytes));
  } catch {
    throw new Error("pi-peers.json is not valid");
  }
}

export function permits(
  config: Configuration,
  machineId: string,
  scopeId: string,
  action: Permission,
): boolean {
  if (!config.scopeIds.includes(scopeId)) {
    return false;
  }

  return (
    machineId !== config.machineId ||
    config.policies.some(
      (policy) =>
        policy.machineId === machineId &&
        policy.scopeId === scopeId &&
        policy.permissions.includes(action),
    )
  );
}

const bidiReordering = /[\u202a-\u202e\u2066-\u2069]/u;

export function visibleText(value: string): string {
  return Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;

    return code <= 8 ||
      (code >= 11 && code <= 31) ||
      (code >= 127 && code <= 159) ||
      bidiReordering.test(character)
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
}

export function plainText(value: string): string {
  return Array.from(value.toWellFormed(), (character) => {
    const code = character.codePointAt(0) ?? 0;

    return code <= 31 || (code >= 127 && code <= 159) || bidiControl.test(character)
      ? " "
      : character;
  })
    .join("")
    .replaceAll(/\s+/gu, " ")
    .trim();
}
