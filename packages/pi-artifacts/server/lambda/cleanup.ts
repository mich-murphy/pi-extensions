import { cleanUp } from "../cleanup.ts";
import type { CleanupReport } from "../cleanup.ts";
import { openServices } from "../services.ts";

const { blobs, now, report, table } = openServices();

export async function handler(): Promise<CleanupReport> {
  const result = await cleanUp({ blobs, now, table });
  report(
    `cleanup finished: ${result.expired} expired, ${result.deleted} deleted, ${result.uploads} uploads cleared`,
  );

  return result;
}
