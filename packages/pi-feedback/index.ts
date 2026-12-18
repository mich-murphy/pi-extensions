import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compactLedger } from "./compact.ts";
import { registerFeedback } from "./feedback.ts";
import type { FeedbackRegistration } from "./feedback.ts";
import { ledgerPath } from "./ledger.ts";
import { ownPackages } from "./packages.ts";
import { TRIAGE_TIMEOUT } from "./triage-exec.ts";
import { registerTriageTool } from "./triage-tool.ts";
import type { TriageRegistration } from "./triage-tool.ts";
import { TRIAGE_ENV } from "./triage-verdict.ts";

const PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("cli.ts", import.meta.url));

function nodeEvenWhenPiIsBunCompiled(): string {
  return process.versions.bun === undefined ? process.execPath : "node";
}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-6).join("\n");
}

export default function feedback(
  pi: FeedbackRegistration & TriageRegistration & Pick<ExtensionAPI, "exec">,
): void {
  if (process.env[TRIAGE_ENV] === "1") {
    registerTriageTool(pi);

    return;
  }

  const agentDir = getAgentDir();
  const ledger = ledgerPath(agentDir);
  const triages = new Map<AbortController, Promise<unknown>>();
  registerFeedback(pi, {
    ledger,
    compact: async () => {
      await compactLedger(ledger);
    },
    agentDir,
    home: homedir(),
    packagesDir: PACKAGES_DIR,
    ownPackages: [...ownPackages()],
    piVersion: VERSION,
    triage: async (model) => {
      const stop = new AbortController();
      const running = pi.exec(
        nodeEvenWhenPiIsBunCompiled(),
        [
          "--experimental-strip-types",
          CLI,
          "triage",
          ...(model === undefined ? [] : ["--model", model]),
        ],
        { timeout: TRIAGE_TIMEOUT, signal: stop.signal },
      );
      triages.set(stop, running);

      try {
        const ran = await running;

        return { code: ran.code, text: lastLines(`${ran.stdout}${ran.stderr}`) };
      } finally {
        triages.delete(stop);
      }
    },
  });

  pi.on("session_shutdown", async () => {
    for (const stop of triages.keys()) {
      stop.abort();
    }

    await Promise.allSettled(triages.values());
  });
}
