import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Schema } from "effect";
import { errnoCode } from "../shared/errno.ts";

const Config = Schema.Struct({
  version: Schema.Literal(1),
  url: Schema.String.check(Schema.isPattern(/^https?:\/\/[^/\s]+$/u)),
  token: Schema.String.check(Schema.isPattern(/^[\w-]{43}$/u)),
});

export type Config = typeof Config.Type;

const decodeConfig = Schema.decodeUnknownSync(Schema.fromJsonString(Config));

export function configPath(agentDir: string): string {
  return join(agentDir, "pi-artifacts.json");
}

export function readConfig(path: string): Config | undefined {
  let text: string;

  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      return undefined;
    }

    throw error;
  }

  try {
    return decodeConfig(text);
  } catch {
    throw new Error(`${path} is not valid. Fix it, or move it away and run /artifacts setup.`);
  }
}

export function writeConfig(path: string, config: Config): void {
  mkdirSync(dirname(path), { recursive: true });
  const draft = `${path}.${process.pid}.tmp`;
  writeFileSync(draft, `${JSON.stringify(config, undefined, 2)}\n`, { mode: 0o600 });
  renameSync(draft, path);
}
