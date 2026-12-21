import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  composite,
  floats,
  integers,
  optional,
  sampledFrom,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { formatClaudeUsageStatus } from "../sdk-usage";
import type { ClaudeUsageStatus } from "../sdk-usage";

const settings = propertySettings(200);

const reportKinds = ["unavailable", "absent", "windows"] as const;
const billing = ["enabled", "disabled", "unknown"] as const;
const reportReach = [...reportKinds, ...billing, "mixed null fields"] as const;

function drawFormatWindow(tc: TestCase) {
  const usedPercent = tc.draw(
    optional(integers({ minValue: 0, maxValue: 10_000 })),
    "usage centipercent",
  );
  const day = tc.draw(integers({ minValue: 1, maxValue: 28 }), "reset day");
  const offset = tc.draw(integers({ minValue: 1, maxValue: 9 }), "reset offset hour");
  const unknownTime = tc.draw(booleans(), "reset unavailable");
  const date = `2030-01-${String(day).padStart(2, "0")}T`;
  return {
    usedPercent: usedPercent === null ? null : usedPercent / 100,
    utc: unknownTime ? null : `${date}12:00:00Z`,
    local: unknownTime ? null : `${date}${12 + offset}:00:00+0${offset}:00`,
  };
}

function drawReport(tc: TestCase) {
  const mode = tc.draw(sampledFrom(reportKinds), "report kind");
  const flag = tc.draw(sampledFrom(billing), "Extra Usage billing state");
  const rows = tc.draw(arrays(composite(drawFormatWindow), { minSize: 2, maxSize: 4 }), "windows");
  return { mode, flag, rows: mode === "absent" ? [] : rows };
}

function statusFor(
  { mode, flag, rows }: ReturnType<typeof drawReport>,
  form: "utc" | "local",
): ClaudeUsageStatus {
  return {
    subscriptionType: "synthetic plan",
    rateLimitsAvailable: mode !== "unavailable",
    extraUsageEnabled: { enabled: true, disabled: false, unknown: null }[flag],
    reportedWindows: [],
    windows: rows.map((row, i) => ({
      name: `Window ${i + 1}`,
      usedPercent: row.usedPercent,
      resetsAt: row[form],
    })),
  };
}

function expectedPrefix(name: string, used: number | null) {
  const remaining =
    used === null
      ? "remaining usage unavailable"
      : `${(10_000 - Math.round(used * 100)) / 100}% remaining`;
  return `${name}: ${remaining}, `;
}

function checkFormatRows(status: ClaudeUsageStatus, flag: (typeof billing)[number], text: string) {
  const lines = text.split("\n");
  for (const [i, window] of status.windows.entries()) {
    const line = lines[i] ?? "";
    const prefix = expectedPrefix(window.name, window.usedPercent);
    assert.ok(line.startsWith(prefix), line);
    const reset = line.slice(prefix.length);
    if (window.resetsAt === null) {
      assert.equal(reset, "reset time unavailable");
    } else {
      assert.match(reset, /^resets .+$/u);
    }
  }
  assert.deepEqual(
    lines.slice(status.windows.length),
    flag === "unknown" ? [] : [`Extra usage: ${flag}`],
  );
}

function checkReport(tc: TestCase, hit: (label: (typeof reportReach)[number]) => void) {
  const report = drawReport(tc);
  const status = statusFor(report, "utc");
  const text = formatClaudeUsageStatus(status);
  hit(report.mode);
  if (report.mode === "unavailable") {
    assert.equal(text, "Claude plan usage is unavailable for the current authentication method.");
    return;
  }
  if (report.mode === "absent") {
    assert.equal(text, "Claude returned no plan usage windows.");
    return;
  }
  checkFormatRows(status, report.flag, text);
  assert.equal(formatClaudeUsageStatus(statusFor(report, "local")), text);
  hit(report.flag);
  if (report.rows.some((row) => (row.usedPercent === null) !== (row.utc === null))) {
    hit("mixed null fields");
  }
}

describe("formatClaudeUsageStatus properties", () => {
  test("remaining percentage has at most two decimals and is within rounding of 100 - used", () => {
    new Hegel((tc) => {
      const used = tc.draw(floats({ minValue: 0, maxValue: 100, allowNan: false }), "used");

      const text = formatClaudeUsageStatus({
        subscriptionType: null,
        rateLimitsAvailable: true,
        reportedWindows: [],
        windows: [{ name: "W", usedPercent: used, resetsAt: null }],
        extraUsageEnabled: null,
      });

      const match = /^W: (?<remaining>\d+(?:\.\d{1,2})?)% remaining, /u.exec(text);
      assert.ok(match?.groups, `unexpected rendering: ${text}`);
      const remaining = Number(match.groups.remaining);
      assert.ok(Math.abs(remaining - (100 - used)) <= 0.005 + 1e-9, text);
    })
      .settings(settings)
      .runSync();
  });

  test("keeps ordered usage rows, unknown fields and billing flags distinct across equivalent reset offsets", async () => {
    await reachRun(propertySettings(65), reportReach, checkReport);
  });
});
