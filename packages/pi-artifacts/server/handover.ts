import { artifactKey } from "./keys.ts";
import { decodeArtifact } from "./model.ts";
import { readAll } from "./table.ts";
import type { Table } from "./table.ts";

export async function handOver(
  table: Table,
  successors: ReadonlyMap<string, string>,
): Promise<void> {
  if (successors.size === 0) {
    return;
  }

  const items = await readAll(table, "artifact");
  await Promise.all(
    items.map(async (item) => {
      const { id, owner, state } = decodeArtifact(item);
      const successor = successors.get(owner);

      if (successor !== undefined && state === "live") {
        await table.transact([
          table.change(artifactKey(id), {
            set: { owner: successor },
            when: "#state = :live AND #owner = :previous",
            values: { live: "live", previous: owner },
          }),
        ]);
      }
    }),
  );
}
