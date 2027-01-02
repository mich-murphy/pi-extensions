import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import process from "node:process";
import { Option, Schema } from "effect";
import { claudeVariable } from "../environment-variables";

const MINIMUM_VERSION = [2, 1, 317] as const;
export const MIN_CLAUDE_CODE_VERSION = MINIMUM_VERSION.join(".");

type Version = readonly [number, number, number];

function parseVersion(input: string): Version | undefined {
  const parts = /(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/u.exec(input);

  if (parts === null) {
    return undefined;
  }

  const { major, minor, patch } = parts.groups ?? {};
  const version = [Number(major), Number(minor), Number(patch)] as const;

  return version.every((part) => Number.isSafeInteger(part)) ? version : undefined;
}

function isBelowMinimum(actual: Version): boolean {
  const difference = actual.map((part, index) => part - (MINIMUM_VERSION[index] ?? 0));

  return (difference.find((part) => part !== 0) ?? 0) < 0;
}

export function isBelowMinimumClaudeCode(version: string): boolean {
  const parsed = parseVersion(version);

  return parsed !== undefined && isBelowMinimum(parsed);
}

const decodeInit = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literal("system"),
    subtype: Schema.Literal("init"),
    claude_code_version: Schema.String,
  }),
);

export function tooOldClaudeCode(message: unknown): string | undefined {
  const init = Option.getOrUndefined(decodeInit(message));
  const version = init === undefined ? undefined : parseVersion(init.claude_code_version);

  return version !== undefined && isBelowMinimum(version) ? version.join(".") : undefined;
}

function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }

    if (platform !== "win32") {
      accessSync(path, constants.X_OK);
    }

    return true;
  } catch {
    return false;
  }
}

export function resolveClaudeExecutable(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const override = claudeVariable(env, "PI_CLAUDE_PATH")?.trim();

  if (override !== undefined && override !== "") {
    return isExecutableFile(override, platform) ? override : undefined;
  }

  const path = env.PATH;
  if (path === undefined) {
    return undefined;
  }

  const names = executableNames(env, platform);

  return path
    .split(delimiter)
    .filter(Boolean)
    .flatMap((directory) => names.map((name) => join(directory, name)))
    .find((candidate) => isExecutableFile(candidate, platform));
}

function executableNames(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  if (platform !== "win32") {
    return ["claude"];
  }

  return (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean)
    .map((extension) => `claude${extension.toLowerCase()}`);
}
