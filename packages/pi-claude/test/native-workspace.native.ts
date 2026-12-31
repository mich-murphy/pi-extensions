import assert from "node:assert/strict";
import { access, readdir } from "node:fs/promises";
import { withWorkspace } from "./support/workspace";
import type { Workspace } from "./support/workspace";

export async function withCheckedWorkspace(run: (workspace: Workspace) => Promise<void>) {
  let root: string | undefined;
  try {
    await withWorkspace(async (ws) => {
      root = ws.root;
      try {
        await run(ws);
      } finally {
        const entries = await readdir(ws.root, { recursive: true, withFileTypes: true });
        assert(!entries.some((entry) => entry.isSocket()), "offline fixture left a socket");
      }
    });
  } finally {
    if (root !== undefined) {
      await assert.rejects(access(root), { code: "ENOENT" });
    }
  }
}
