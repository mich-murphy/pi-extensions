import { describe, expect, test, vi } from "vitest";
import {
  outcomeLevel,
  outcomeLines,
  outcomeText,
  storedOutcome,
} from "../../onboarding/menu/progress.js";
import { afterSave, failedWith, pendingOutcome } from "../../onboarding/outcome.js";
import { sharedFolder } from "../../onboarding/refusal.js";
import { extensionHost, sandbox } from "./support.js";
import { answer } from "./terminal-menu.ts";

describe("Peers menu results", () => {
  test("Refusals show the action, folder and remedy without technical details", async () => {
    await sandbox();
    const fix = "Run chmod go-w /home/dev/scratch, then try again.";
    const setup = failedWith("Setup failed", sharedFolder("/home/dev/scratch"), "unused");
    const repair = failedWith("Repair failed", sharedFolder("/home/dev/scratch"), "unused");
    expect(outcomeLines(setup)).toStrictEqual([
      "✗ Setup failed: /home/dev/scratch is writable by other users",
      `Next: ${fix}`,
    ]);
    expect(outcomeLines(repair)).toStrictEqual([
      "✗ Repair failed: /home/dev/scratch is writable by other users",
      `Next: ${fix}`,
    ]);
    const pending = pendingOutcome("Settings saved", "Choose Reconnect.");
    const success = { ok: true, headline: "✓ Ready", facts: [] };
    expect([setup, pending, success].map((outcome) => outcomeLevel(outcome))).toStrictEqual([
      "error",
      "warning",
      "info",
    ]);
    expect([setup, pending, success].map((outcome) => outcomeText(outcome))).toStrictEqual([
      `Setup failed: /home/dev/scratch is writable by other users. ${fix}`,
      "Settings saved but not active yet. Choose Reconnect.",
      "✓ Ready",
    ]);
  });

  test("Result notifications trim padded text without dropping punctuation inside the headline", async () => {
    await sandbox();
    const report = {
      ok: false,
      headline: " \t! Check failed at step ! three \n",
      facts: [],
      notice: "  Nothing changed.  ",
      next: "  Choose Reconnect.  ",
    };
    expect(outcomeText({ ...report, headline: "Stopped at step ! three" })).toMatch(
      /^Stopped at step ! three\./u,
    );
    expect(outcomeText(report)).toBe(
      "Check failed at step ! three. Nothing changed. Choose Reconnect.",
    );
    expect(outcomeLines(report)).toStrictEqual([
      "! Check failed at step ! three",
      "Nothing changed.",
      "Next: Choose Reconnect.",
    ]);
  });

  test.each([
    { name: "plain Error", error: new Error("Key file missing"), detail: ["Key file missing"] },
    {
      name: "safe 240-character reason",
      error: new Error("a".repeat(240)),
      detail: ["a".repeat(240)],
    },
    { name: "241-character reason", error: new Error("a".repeat(241)), detail: [] },
    {
      name: "trailing period",
      error: new Error("Saved settings changed; review again."),
      detail: ["Saved settings changed; review again"],
    },
    {
      name: "dotted gateway version and trailing period",
      error: new Error("Gateway 1.2.3 did not respond."),
      detail: ["Gateway 1.2.3 did not respond"],
    },
    { name: "syntax error", error: new SyntaxError("secret token"), detail: [] },
    {
      name: "permission errno",
      error: Object.assign(new Error("/home/x"), { code: "EACCES" }),
      detail: [],
    },
    {
      name: "spawn errno",
      error: Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }),
      detail: [],
    },
    { name: "JSON-looking message", error: new Error('quote {"secret": 1}'), detail: [] },
    { name: "catalog path", error: new Error("Invalid catalog /computer"), detail: [] },
    {
      name: "readable catalog rejection",
      error: new Error(
        "The gateway install plan does not match the trusted release for this computer",
      ),
      detail: ["The gateway install plan does not match the trusted release for this computer"],
    },
  ])("Failure technical details handle $name safely", async ({ error, detail }) => {
    await sandbox();
    expect(failedWith("Setup failed", error, "Try again.")).toStrictEqual({
      ok: false,
      headline: "✗ Setup failed: unexpected error",
      facts: [],
      next: "Try again.",
      technical: detail,
    });
  });

  test("A saved setup with no safe error detail sends the user to reconnect without a diagnostic", async () => {
    await sandbox();
    const result = afterSave(new Error("Could not read /private/key"));
    expect(result.ok).toBe(false);
    expect(result.headline).toContain("Settings saved");
    expect(result.next).toContain("Choose Reconnect");
    expect(result.technical).toStrictEqual([]);
  });

  test("A refusal after saving preserves the saved-state warning and the specific remedy", async () => {
    await sandbox();
    const result = afterSave(sharedFolder("/home/dev/scratch"), ["Gateway was not started"]);
    expect(result.headline).toContain("Settings saved");
    expect(result.next).toContain("Run chmod go-w /home/dev/scratch");
    expect(result.technical).toStrictEqual(["Gateway was not started"]);
  });

  test("Stored reports reject malformed values, bound raw rows and restore safe display order", async () => {
    await expectStoredReport();
  });

  test("A secret thrown by approved work is redacted from the outcome and its native report", async () => {
    const box = await sandbox();
    const acquire = vi
      .fn<() => Promise<string>>()
      .mockRejectedValue(new SyntaxError("secret token"));
    const host = extensionHost(box, {
      setup: { backend: { acquire }, description: "Offline source" },
    });
    const done = host.command("setup");
    await answer(host.menu, 0, "Apply: Ready");
    await answer(host.menu, 1, "Apply");
    await done;
    expect(acquire).toHaveBeenCalledOnce();
    expect(storedOutcome(host.reports.items[0]?.data)).toMatchObject({
      ok: false,
      headline: "✗ Setup failed: unexpected error",
      facts: [],
    });
    expect(JSON.stringify(host.reports.items)).not.toContain("secret token");
    const report = await host.menu.screen(2);
    expect(report.title).not.toContain("secret token");
  });
});

async function expectStoredReport() {
  await sandbox();
  expect(storedOutcome(null)).toBeUndefined();
  expect(storedOutcome({ ok: "yes", headline: "x", facts: [] })).toBeUndefined();
  const restored = storedOutcome({
    ok: false,
    headline: "✗ Bad\u001b[31m\nsecond line",
    notice: "n".repeat(161),
    next: "x".repeat(321),
    grant: "grant\u202e",
    facts: [
      ["a".repeat(160), "b".repeat(161)],
      ["invalid", 4],
      ...Array.from({ length: 10 }, (_, i) => [`Fact ${i}`, "one  two"]),
      ["hidden", "extra"],
    ],
    technical: [
      "t".repeat(640),
      "u".repeat(641),
      5,
      ...Array.from({ length: 21 }, (_, i) => `detail ${i}`),
      "hidden detail",
    ],
  });
  expect(restored).toBeDefined();
  if (restored === undefined) {
    throw new Error("A valid report was lost");
  }
  expect(restored.grant).toBe("grant\u202e");
  expect(outcomeLines(restored)).toStrictEqual([
    String.raw`✗ Bad\u001b[31m second line`,
    `${"n".repeat(159)}…`,
    `Next: ${"x".repeat(319)}…`,
    String.raw`grant\u202e`,
    `${"a".repeat(160)}: ${"b".repeat(159)}…`,
    ...Array.from({ length: 10 }, (_, i) => `Fact ${i}: one two`),
    "Technical details:",
    `  ${"t".repeat(640)}`,
    `  ${"u".repeat(639)}…`,
    ...Array.from({ length: 21 }, (_, i) => `  detail ${i}`),
  ]);
  expect(
    storedOutcome({ ok: true, headline: "h".repeat(161), facts: [], technical: ["a", 5] }),
  ).toStrictEqual({ ok: true, headline: `${"h".repeat(159)}…`, facts: [], technical: ["a"] });
}
