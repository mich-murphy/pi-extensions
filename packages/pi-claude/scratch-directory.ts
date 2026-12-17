import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { errnoCode } from "../shared/errno";

export function prepareScratchDirectory(sessionId: string): string {
  const uid = process.getuid?.();
  const root = process.platform === "darwin" ? "/tmp" : tmpdir();
  const key = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  const path = join(root, `pi-claude-${uid ?? "user"}-${key}`);

  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (errnoCode(error) !== "EEXIST") {
      throw error;
    }
  }

  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o777) !== 0o700))
  ) {
    throw new Error(`Pi session scratch path is not a private directory: ${path}`);
  }

  return path;
}
