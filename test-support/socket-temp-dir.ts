import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_MAX_SOCKET_BYTES = 100;
const DEFAULT_SUFFIX_BYTES = 36;
const MKDTEMP_RANDOM_LENGTH = 6;
const SHORT_FALLBACK_ROOT = "/tmp";

export type SocketTempOptions = {
  readonly suffixBytes?: number;
  readonly maxSocketBytes?: number;
};

function resolveDir(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

function fitsBudget(
  base: string,
  prefix: string,
  suffixBytes: number,
  maxSocketBytes: number,
): boolean {
  const leaf = `${prefix}${"x".repeat(MKDTEMP_RANDOM_LENGTH)}`;
  const fullBytes = Buffer.byteLength(join(base, leaf)) + 1 + suffixBytes;

  return fullBytes <= maxSocketBytes;
}

export function socketTempRoot(prefix: string, options: SocketTempOptions = {}): string {
  const suffixBytes = options.suffixBytes ?? DEFAULT_SUFFIX_BYTES;
  const maxSocketBytes = options.maxSocketBytes ?? DEFAULT_MAX_SOCKET_BYTES;
  const primary = resolveDir(tmpdir());

  if (fitsBudget(primary, prefix, suffixBytes, maxSocketBytes)) {
    return primary;
  }

  return existsSync(SHORT_FALLBACK_ROOT) ? resolveDir(SHORT_FALLBACK_ROOT) : primary;
}

export function mkdtempSocketSync(prefix: string, options?: SocketTempOptions): string {
  return realpathSync(mkdtempSync(join(socketTempRoot(prefix, options), prefix)));
}

export async function mkdtempSocket(prefix: string, options?: SocketTempOptions): Promise<string> {
  return realpath(await mkdtemp(join(socketTempRoot(prefix, options), prefix)));
}
