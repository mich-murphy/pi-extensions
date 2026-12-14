import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { signal } from "./events.ts";

const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));

describe("pi-feedback CLI", () => {
  test("queue exits cleanly when its stdout reader closes early", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-feedback-cli-"));
    try {
      const ledgerDir = join(root, "harness-feedback");
      await mkdir(ledgerDir);
      const rows = Array.from({ length: 8192 }, (_, n) =>
        JSON.stringify(
          signal({ n, session: "queue", fingerprint: `read: ${n}`, error: "界".repeat(80) }),
        ),
      );
      await writeFile(join(ledgerDir, "ledger.jsonl"), rows.join("\n"));

      const child = spawn(process.execPath, ["--experimental-strip-types", cli, "queue"], {
        env: { ...process.env, PI_CODING_AGENT_DIR: root },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 4000,
        killSignal: "SIGKILL",
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").once("data", (chunk: string) => {
        stdout = chunk;
        child.stdout.destroy();
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        stderr += chunk;
      });

      const status = await once(child, "close");
      expect({ status, stderr }).toStrictEqual({ status: [0, null], stderr: "" });
      expect(stdout).toMatch(/^READY\s+RANK/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
