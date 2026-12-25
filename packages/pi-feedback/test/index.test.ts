import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import piFeedback from "../index.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { fakePi } from "./fake-pi.ts";
import { FEEDBACK_TOOL } from "./names.ts";

const PACKAGES_DIR = fileURLToPath(new URL("../..", import.meta.url));

describe("extension factory", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-index-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("reports the former triage keyword as a reason without offering it as a command", async () => {
    const pi = fakePi(PACKAGES_DIR, root);
    piFeedback(pi.pi);
    expect(pi.completions("")).toStrictEqual(["on", "off"]);
    expect(pi.completions("t")).toStrictEqual([]);
    expect(pi.commandDescription()).toBe(
      "Turn harness feedback on or off, or report a problem with /feedback <reason>",
    );

    await pi.command(" triage ");
    await pi.command("triage is broken");

    await expect(readLedger(ledgerPath(root))).resolves.toMatchObject({
      events: [
        { type: "user", reason: "triage" },
        { type: "user", reason: "triage is broken" },
      ],
      skipped: 0,
    });
    expect(pi.notifications).toHaveLength(2);
    for (const { message, level } of pi.notifications) {
      expect(level).toBe("info");
      expect(message).toMatch(/^Feedback recorded in /u);
      expect(message).not.toMatch(/triag/iu);
    }
  });

  test("registers the tool and writes to the agent directory's ledger", async () => {
    const pi = fakePi(PACKAGES_DIR);
    piFeedback(pi.pi);
    expect(pi.tools.map((tool) => tool.name)).toStrictEqual([FEEDBACK_TOOL]);

    await pi.end(
      "pi_claude_sdk_validation_error",
      true,
      "The SDK tried to call an undeclared tool.",
    );
    const { events } = await readLedger(ledgerPath(root));
    expect(events).toMatchObject([
      {
        type: "signal",
        tool: "pi_claude_sdk_validation_error",
        owner: "pi-claude",
        piVersion: VERSION,
      },
    ]);
  });
});
