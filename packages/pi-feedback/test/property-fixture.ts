import { appendFile, chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registerFeedback } from "../feedback.ts";
import type { FeedbackParams } from "../feedback.ts";
import { ledgerPath } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";

export const reportParams: FeedbackParams = {
  kind: "workaround",
  area: "pi-claude",
  component: "pi-claude",
  summary: "Synthetic report",
  expected: "Stable output",
  actual: "Output changed",
  impact: "slowed",
};

export async function withBlockedAppend(file: string, action: () => Promise<void>) {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, "", { mode: 0o600 });
  await chmod(file, 0o400);
  try {
    await action();
  } finally {
    await chmod(file, 0o600);
  }
}

export async function withFeedback<T>(
  check: (fixture: {
    readonly root: string;
    readonly ledger: string;
    readonly pi: ReturnType<typeof fakePi>;
    readonly settings: Parameters<typeof registerFeedback>[1];
  }) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "feedback-property-"));
  try {
    const agentDir = join(root, "agent");
    const ledger = ledgerPath(agentDir);
    const pi = fakePi(root, agentDir);
    const settings = {
      ledger,
      packagesDir: root,
      ownPackages: ["pi-claude", "pi-skills"],
      agentDir,
      home: root,
      piVersion: "test",
      clock: fakeClock(),
    };
    registerFeedback(pi.pi, settings);
    return await check({ root, ledger, pi, settings });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
