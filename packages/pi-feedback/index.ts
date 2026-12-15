import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { compactLedger } from "./compact.ts";
import { registerFeedback } from "./feedback.ts";
import type { FeedbackRegistration } from "./feedback.ts";
import { ledgerPath } from "./ledger.ts";
import { registerTriageTool } from "./triage-tool.ts";
import type { TriageRegistration } from "./triage-tool.ts";
import { TRIAGE_ENV } from "./triage-verdict.ts";

const PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));
const CLI = fileURLToPath(new URL("cli.ts", import.meta.url));
const TRIAGE_TIMEOUT = 90 * 60_000;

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
  registerFeedback(pi, {
    ledger,
    compact: async () => {
      await compactLedger(ledger);
    },
    agentDir,
    home: homedir(),
    packagesDir: PACKAGES_DIR,
    ownPackages: readdirSync(PACKAGES_DIR).filter((name) => name.startsWith("pi-")),
    piVersion: VERSION,
    triage: async (model) => {
      const ran = await pi.exec(
        process.execPath,
        [
          "--experimental-strip-types",
          CLI,
          "triage",
          ...(model === undefined ? [] : ["--model", model]),
        ],
        { timeout: TRIAGE_TIMEOUT },
      );

      return { code: ran.code, text: lastLines(`${ran.stdout}${ran.stderr}`) };
    },
  });
}
