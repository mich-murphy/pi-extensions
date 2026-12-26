import { rm } from "node:fs/promises";
import { digest, regularBytes, durableRename as rename, stagePrivate } from "./files.js";
import { SETTINGS_CHANGED } from "./refusal.js";

export async function replaceOwned(path: string, expected: string, content: string): Promise<void> {
  const bytes = await regularBytes(path);

  if (bytes === undefined || digest(bytes) !== expected) {
    throw SETTINGS_CHANGED();
  }

  const temporary = await stagePrivate(path, content);

  try {
    const current = await regularBytes(path);

    if (current === undefined || digest(current) !== expected) {
      throw SETTINGS_CHANGED();
    }

    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });

    throw error;
  }
}
