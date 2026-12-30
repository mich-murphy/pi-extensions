import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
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

export function searchBuild(entry: string): string | undefined {
  if (!isAbsolute(entry)) {
    return undefined;
  }

  try {
    const canonical = realpathSync(entry);
    const dir = dirname(canonical);

    if (basename(canonical) !== "index.ts" || basename(dir) !== "pi-search") {
      return undefined;
    }

    const hashes = SOURCES.map((source) => {
      const file = resolve(dir, source);

      if (realpathSync(file) !== file || !statSync(file).isFile()) {
        throw new Error("Unexpected source layout");
      }

      return createHash("sha256").update(readFileSync(file)).digest("hex");
    });

    return createHash("sha256")
      .update(JSON.stringify(["pi-search-v1", ...hashes]))
      .digest("hex");
  } catch {
    return undefined;
  }
}
