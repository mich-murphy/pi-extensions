import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionExporter } from "./bundle.ts";
import type { Exec } from "./snapshot.ts";

const TIMEOUT_MS = 60_000;

export function sessionExporter(exec: Exec, signal: AbortSignal | undefined): SessionExporter {
  return async (session) => {
    const directory = await mkdtemp(join(tmpdir(), "pi-artifacts-session-"));
    const source = join(directory, "session.jsonl");
    const page = join(directory, "session.html");

    try {
      await writeFile(source, session, { mode: 0o600, flag: "wx" });
      const { code, stderr } = await exec("pi", ["--export", source, page], {
        cwd: directory,
        timeout: TIMEOUT_MS,
        ...(signal === undefined ? null : { signal }),
      });

      if (code !== 0) {
        throw new Error(`Pi could not export the session. ${stderr.trim()}`);
      }

      return await readFile(page);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
}
