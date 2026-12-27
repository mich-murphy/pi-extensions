import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";

const SOURCES = [
  "index.ts",
  "search.ts",
  "history.ts",
  "../shared/on-off-command.ts",
  "../shared/session-setting.ts",
  "../shared/session-toggle.ts",
];

export type Counts = {
  failures: number;
  successes: number;
  unknown: number;
  withOtherMaterial: number;
};

export const emptyCounts = (): Counts => ({
  failures: 0,
  successes: 0,
  unknown: 0,
  withOtherMaterial: 0,
});

export function add(counts: Counts, next: Counts): Counts {
  return {
    failures: counts.failures + next.failures,
    successes: counts.successes + next.successes,
    unknown: counts.unknown + next.unknown,
    withOtherMaterial: counts.withOtherMaterial + next.withOtherMaterial,
  };
}

export async function searchBuild(entry: string): Promise<string | undefined> {
  if (!isAbsolute(entry)) {
    return undefined;
  }

  try {
    const canonical = await realpath(entry);
    const dir = dirname(canonical);

    if (basename(canonical) !== "index.ts" || basename(dir) !== "pi-search") {
      return undefined;
    }

    const hashes = await Promise.all(
      SOURCES.map(async (source) => {
        const file = resolve(dir, source);
        const [canonicalFile, info] = await Promise.all([realpath(file), stat(file)]);

        if (canonicalFile !== file || !info.isFile()) {
          throw new Error("Unexpected source layout");
        }

        return createHash("sha256")
          .update(await readFile(file))
          .digest("hex");
      }),
    );

    return createHash("sha256")
      .update(JSON.stringify(["pi-search-v1", ...hashes]))
      .digest("hex");
  } catch {
    return undefined;
  }
}
