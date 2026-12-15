import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { getAgentDir, VERSION } from "@earendil-works/pi-coding-agent";
import { compactLedger } from "./compact.ts";
import { registerFeedback } from "./feedback.ts";
import type { FeedbackRegistration } from "./feedback.ts";
import { ledgerPath } from "./ledger.ts";

const PACKAGES_DIR = fileURLToPath(new URL("..", import.meta.url));

export default function feedback(pi: FeedbackRegistration): void {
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
  });
}
