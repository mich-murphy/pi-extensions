import type { Blobs } from "./blobs.ts";
import { STORAGE_KEY, artifactKey, artifactPrefix, uploadKey, uploadPrefix } from "./keys.ts";
import { DAY_MS, decodeArtifact, decodeUpload } from "./model.ts";
import type { Artifact, Upload } from "./model.ts";
import type { Key, Kind, Table } from "./table.ts";

const PAGE = 100;
const UPLOAD_GRACE_MS = 3_600_000;

export type CleanupOptions = {
  readonly table: Table;
  readonly blobs: Blobs;
  readonly now: () => number;
};

export type CleanupReport = {
  readonly expired: number;
  readonly deleted: number;
  readonly uploads: number;
};

export async function cleanUp({ blobs, now, table }: CleanupOptions): Promise<CleanupReport> {
  const time = now();

  const readAll = async (kind: Kind, cursor?: string): Promise<ReadonlyArray<unknown>> => {
    const page = await table.readPage(kind, PAGE, cursor);

    return page.cursor === undefined
      ? page.items
      : [...page.items, ...(await readAll(kind, page.cursor))];
  };

  const release = async (key: Key, state: string, bytes: number): Promise<void> => {
    await table.transact([
      table.remove(key, { when: "#state = :state", values: { state } }),
      table.change(STORAGE_KEY, { add: { bytes: -bytes }, when: "attribute_exists(#bytes)" }),
    ]);
  };

  const expire = async ({ expiresAt, id }: Artifact): Promise<boolean> =>
    table.transact([
      table.change(artifactKey(id), {
        set: { state: "deleting", deletedAt: time },
        when: "#state = :live AND #expiresAt = :expiresAt",
        values: { live: "live", expiresAt },
      }),
    ]);

  const purge = async ({ id, storedBytes }: Artifact): Promise<void> => {
    const key = artifactKey(id);
    await blobs.removeAll(artifactPrefix(id));
    await table.removeChildren(key);
    await release(key, "deleting", storedBytes);
  };

  const finishUpload = async (upload: Upload): Promise<void> => {
    const { artifactId, id, newBytes, state } = upload;
    const key = uploadKey(id);

    if (state === "committed") {
      await release(key, "committed", 0);

      return;
    }

    const abandoned =
      state === "abandoned" ||
      (await table.transact([
        table.change(key, {
          set: { state: "abandoned" },
          when: "#state = :open",
          values: { open: "open" },
        }),
      ]));

    if (abandoned) {
      await blobs.removeAll(uploadPrefix(artifactId, id));
      await release(key, "abandoned", newBytes);
    }
  };

  const [artifactItems, uploadItems] = await Promise.all([readAll("artifact"), readAll("upload")]);
  const artifacts = artifactItems.map((item) => decodeArtifact(item));
  const uploads = uploadItems
    .map((item) => decodeUpload(item))
    .filter(({ updatedAt }) => updatedAt <= time - DAY_MS);
  const expired = await Promise.all(
    artifacts
      .filter(({ expiresAt, state }) => state === "live" && expiresAt <= time)
      .map(async (artifact) => expire(artifact)),
  );
  const purged = artifacts.filter(
    ({ deletedAt, state }) =>
      state === "deleting" && deletedAt !== undefined && deletedAt <= time - UPLOAD_GRACE_MS,
  );
  await Promise.all(purged.map(async (artifact) => purge(artifact)));
  await Promise.all(uploads.map(async (upload) => finishUpload(upload)));

  return {
    expired: expired.filter(Boolean).length,
    deleted: purged.length,
    uploads: uploads.length,
  };
}
