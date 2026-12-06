import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach.ts";
import type { Hit } from "../../../test-support/hegel-reach.ts";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.ts";
import { readLedger } from "../ledger.ts";
import { createAttribution } from "../owner.ts";
import { withFeedback } from "./property-fixture.ts";

const packagesDir = "/fixture/packages";
const sources = {
  owned: `${packagesDir}/pi-skills`,
  sibling: `${packagesDir}-old/pi-skills`,
  relative: "pi-skills",
  foreign: `${packagesDir}/pi-skills-extra`,
};
const sourceCases = ["owned", "sibling", "relative", "foreign"] as const;
const pathCases = ["all present", "mixed", "none named", "escaped"] as const;

function checkOwner(tc: TestCase, hit: Hit<(typeof sourceCases)[number]>) {
  const source = tc.draw(sampledFrom(sourceCases), "tool source class");
  const n = tc.draw(integers({ minValue: 0, maxValue: 999 }), "source suffix");
  const claude = tc.draw(booleans(), "Claude allowlisted");
  const command = `inspect-${n}`;
  const error = `/tmp/claude-${n}/scratchpad/file failed`;
  const owners = createAttribution(
    {
      getAllTools: () => [
        {
          name: command,
          sourceInfo: { path: `${sources[source]}/nested/${n}.ts`, source: "local" },
        },
        {
          name: "pi-skills",
          sourceInfo: { path: `${packagesDir}/pi-claude/tool.ts`, source: "local" },
        },
      ],
      getCommands: () => [
        { name: command, sourceInfo: { path: `${packagesDir}/pi-skills/command.ts` } },
        { name: `solo-${n}`, sourceInfo: { path: `${packagesDir}/pi-skills/command.ts` } },
      ],
    },
    {
      packagesDir,
      agentDir: "/fixture/agent",
      home: "/fixture",
      ownPackages: claude ? ["pi-claude", "pi-skills"] : ["pi-skills"],
    },
  );
  const fallback = claude ? "pi-claude" : "unattributed";
  const toolOwner = source === "owned" ? "pi-skills" : fallback;
  expect(owners.forSignal(command, error).owner).toBe(toolOwner);
  expect(owners.forReport(command, error).owner).toBe(toolOwner);
  expect(owners.forReport(`/${command}`, error).owner).toBe("pi-skills");
  expect(owners.forReport(`/${command} status`, error).owner).toBe("pi-skills");
  expect(owners.forReport(`solo-${n}`, "").owner).toBe("unattributed");
  expect(owners.forReport("pi-skills", error).owner).toBe("pi-skills");
  hit(source);
}

async function checkPaths(tc: TestCase, hit: Hit<(typeof pathCases)[number]>) {
  const variant = tc.draw(sampledFrom(pathCases), "path set");
  const n = tc.draw(integers({ minValue: 1, maxValue: 999 }), "filename suffix");
  await withFeedback(async ({ root, pi, ledger, settings }) => {
    const sessions = join(settings.agentDir, "sessions");
    const first = join(sessions, `record-${n}.jsonl`);
    const encoded = `--${root.slice(1).replaceAll("/", "-")}-project--`;
    const second = join(sessions, encoded);
    await mkdir(sessions, { recursive: true });
    await writeFile(first, "");
    if (variant === "all present") {
      await mkdir(second);
    }
    const paths = [`'${first}.'`, `'~/agent/sessions/record-${n}.jsonl'`, `'${encoded}'`];
    const errors = {
      "all present": paths,
      mixed: paths,
      "none named": [],
      escaped: [`'${sessions}/../other'`],
    };
    const error = `Read failed ${errors[variant].join(", ")}`;
    const named = variant === "all present" || variant === "mixed";
    expect(createAttribution(pi.pi, settings).piPathsIn(error)).toStrictEqual(
      named ? [first, second] : [],
    );
    await pi.end("read", true, error);
    const { events } = await readLedger(ledger);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({ type: "signal", owner: "unattributed" });
    expect(Object.hasOwn(event ?? {}, "evidence")).toBe(named);
    expect(Object.hasOwn(event ?? {}, "pathExisted")).toBe(named);
    expect(event).toMatchObject(
      named ? { evidence: "pi-path", pathExisted: variant === "all present" } : {},
    );
  });
  hit(variant);
}

describe("owner properties", () => {
  test("uses explicit command syntax and lets registered ownership beat Claude evidence", async () =>
    reachRun(propertySettings(), sourceCases, checkOwner));

  test(
    "checks every distinct named session path before stamping a signal",
    async () => reachRun(propertySettings(), pathCases, checkPaths),
    propertyTimeout(5000),
  );

  test.fails("does not mistake a sessions-old sibling for a Pi sessions path", () => {
    const settings = { packagesDir, agentDir: "/fixture/agent", home: "/fixture", ownPackages: [] };
    const owners = createAttribution({ getCommands: () => [], getAllTools: () => [] }, settings);
    expect(owners.piPathsIn("Read failed '/fixture/agent/sessions-old/x'")).toStrictEqual([]);
  });
});
