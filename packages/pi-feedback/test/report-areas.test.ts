import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { sampledFrom, text } from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { FEEDBACK_TOOL, registerFeedback } from "../feedback.ts";
import type { FeedbackTool } from "../feedback.ts";
import { ledgerPath, readLedger } from "../ledger.ts";
import { fakeClock } from "./events.ts";
import { fakePi } from "./fake-pi.ts";
import { reportParams } from "./property-fixture.ts";

const PACKAGES = "/repo/packages";
const OWN = ["pi-claude", "pi-feedback", "pi-skills"];

function areasOf(tool: FeedbackTool | undefined): ReadonlyArray<unknown> {
  const area: unknown = tool?.parameters.properties.area;
  assert.ok(typeof area === "object" && area !== null && "enum" in area);
  assert.ok(Array.isArray(area.enum));

  return area.enum;
}

function validate(tool: FeedbackTool, area: string) {
  const checked: unknown = validateToolArguments(tool, {
    type: "toolCall",
    id: "validation",
    name: tool.name,
    arguments: { ...reportParams, area },
  });

  return checked;
}

describe("report areas", () => {
  let root: string;
  let ledger: string;
  let pi: ReturnType<typeof fakePi>;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-feedback-areas-"));
    ledger = ledgerPath(root);
    pi = fakePi(PACKAGES);
    registerFeedback(pi.pi, {
      ledger,
      packagesDir: PACKAGES,
      ownPackages: OWN,
      agentDir: "/home/u/.pi/agent",
      home: "/home/u",
      piVersion: "1.10.0",
      clock: fakeClock(),
    });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("offers only the fixed areas until Pi has loaded every extension", () => {
    expect(areasOf(pi.tools[0])).toStrictEqual(["pi", "instructions", "environment"]);
  });

  test("builds the areas from the registry at session_start, sorted after the fixed ones", () => {
    pi.start("startup");

    expect(areasOf(pi.tools[0])).toStrictEqual([
      "pi",
      "instructions",
      "environment",
      "extension:pi-claude",
      "pi-claude",
      "pi-feedback",
      "pi-skills",
    ]);
  });

  test("re-registers the tool only when the set of areas changes", () => {
    pi.start("startup");
    const afterStart = pi.registrations();
    pi.runStart();
    pi.runStart();
    pi.start("reload");
    expect(pi.registrations()).toBe(afterStart);

    pi.connectMcp("exa", true);
    pi.runStart();
    expect(pi.registrations()).toBe(afterStart + 1);
    expect(areasOf(pi.tools[0])).toContain("mcp:exa");

    pi.connectMcp("exa", false);
    pi.runStart();
    expect(pi.registrations()).toBe(afterStart + 1);
  });

  test("keeps the tool hidden when the areas change while recording is off", async () => {
    pi.start("startup");
    await pi.command("off");
    pi.connectMcp("docs", false);
    pi.runStart();

    expect(areasOf(pi.tools[0])).toContain("mcp:docs");
    expect(pi.tools[0]?.exposure).toBe("hidden");
    expect(pi.active()).not.toContain(FEEDBACK_TOOL);
  });

  test("saves the area with the report and links a built-in failure only by its tool", async () => {
    pi.start("startup");
    pi.runStart();
    await pi.end("read", true, "ENOENT: missing.txt", "read-1");
    await pi.end("bash", true, "Command timed out", "bash-1");
    await pi.call({ ...reportParams, kind: "tool_error", area: "pi", component: " Read " });

    const { events } = await readLedger(ledger);
    expect(events.at(-1)).toMatchObject({
      type: "report",
      area: "pi",
      component: " Read ",
      fingerprint: "pi: read/tool_error",
      owner: "unattributed",
      toolCallIds: ["read-1"],
    });
  });

  test("links every failure of the named package's tools", async () => {
    pi.start("startup");
    pi.runStart();
    await pi.end("pi_claude_sdk_validation_error", true, "Undeclared tool.", "sdk-1");
    await pi.end("read", true, "ENOENT: missing.txt", "read-1");
    await pi.call({ ...reportParams, area: "pi-claude", component: "sdk validation" });

    const { events } = await readLedger(ledger);
    expect(events.at(-1)).toMatchObject({ owner: "pi-claude", toolCallIds: ["sdk-1"] });
  });

  test("Pi accepts every area in the built set", async () => {
    pi.start("startup");
    const [tool] = pi.tools;
    assert.ok(tool);
    const built = areasOf(tool).map(String);

    await reachRun(propertySettings(), built, (tc, hit) => {
      const area = tc.draw(sampledFrom(built), "built area");
      expect(validate(tool, area)).toMatchObject({ area });
      hit(area);
    });
  });

  test("Pi rejects any area outside the built set and lists the allowed ones", async () => {
    pi.start("startup");
    const [tool] = pi.tools;
    assert.ok(tool);

    await reachRun(propertySettings(), [], (tc) => {
      const area = `${tc.draw(text({ maxSize: 40 }), "other area")} outside`;
      expect(() => validate(tool, area)).toThrow(
        /area: expected one of \["pi","instructions","environment","extension:pi-claude"/u,
      );
    });
  });

  test.each([
    ["this repository's packages own their reports", OWN, (area: string) => area],
    [
      "every other area stays unattributed",
      ["pi", "instructions", "environment", "extension:pi-claude"],
      () => "unattributed",
    ],
  ])("owner is a function of the area: %s", async (_name, choices, owner) => {
    pi.start("startup");
    let session = 0;

    await reachRun(propertySettings(), choices, async (tc, hit) => {
      const area = tc.draw(sampledFrom(choices), "area");
      session += 1;
      pi.useSession(`owner-${session}`);
      const result = await pi.call({ ...reportParams, area });
      expect(result.details).toMatchObject({ status: "recorded", owner: owner(area) });
      hit(area);
    });
  });
});
