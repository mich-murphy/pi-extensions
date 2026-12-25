import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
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
  const error = `EACCES: /tmp/claude-${n}/scratchpad/file`;
  const nonPathError = `Could not find edits[0] in /tmp/claude-${n}/scratchpad/file`;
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
  expect(owners.forSignal(command, nonPathError).owner).toBe(
    source === "owned" ? "pi-skills" : "unattributed",
  );
  expect(owners.forReport("pi", error, true).owner).toBe(fallback);
  expect(owners.forReport(`pi-outside-${n}`, error, false).owner).toBe(fallback);
  expect(owners.forReport(`pi-outside-${n}`, "", false).owner).toBe("unattributed");
  expect(owners.forReport("pi-skills", error, false).owner).toBe("pi-skills");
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

const CLAUDE_PATH_FAULTS = [
  "EACCES: permission denied",
  "File name too long",
  "unknown predicate",
  "unrecognized option",
] as const;

const MISSING_PATH_ERRORS = [
  "ENOENT: no such file or directory",
  "cannot access",
  "was deleted and no longer existed",
] as const;

const NON_PATH_ERRORS = [
  "Could not find edits[2] in",
  "Found 2 occurrences of edits[1] in",
  "S603 subprocess call in",
  "Traceback (most recent call last): File",
  "make: *** [all] Error 2 in",
] as const;

const QUARANTINE_SIGNALS = [
  "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters).]",
  "[Base64-like bash output quarantined and kept out of context (9,000 characters).]",
] as const;

const QUARANTINE_COMPONENTS = [
  "bash output quarantine",
  "functions.bash output safety",
  "bash output safety filter",
] as const;

const CLAUDE_EVIDENCE_REACH = [
  "claude-path-error",
  "claude-missing-path-unattributed",
  "claude-non-path-unattributed",
  "quarantine-signal",
  "quarantine-report",
  "claude-uninstalled",
  "pi-session-unattributed",
] as const;

type ClaudeEvidenceReach = (typeof CLAUDE_EVIDENCE_REACH)[number];

const PATH_KINDS = [
  "none",
  "tmp-claude",
  "private-tmp-claude",
  "claude-project",
  "pi-session",
] as const;

type PathKind = (typeof PATH_KINDS)[number];
const ERROR_KINDS = ["path-error", "missing-path", "non-path-error", "quarantine-signal"] as const;
type ErrorKind = (typeof ERROR_KINDS)[number];

function pathSample(kind: PathKind, n: number): string {
  if (kind === "tmp-claude") {
    return `/tmp/claude-${n}/-fixture-dev/scratchpad/f.txt`;
  }

  if (kind === "private-tmp-claude") {
    return `/private/tmp/claude-${n}/-fixture-dev/scratchpad/f.txt`;
  }

  if (kind === "claude-project") {
    return `-fixture-dev-${n}`;
  }

  return kind === "pi-session" ? `/fixture/agent/sessions/s-${n}.jsonl` : `/fixture/repo/f-${n}.ts`;
}

function buildErrorText(tc: TestCase, errorKind: ErrorKind, path: string): string {
  if (errorKind === "quarantine-signal") {
    return tc.draw(sampledFrom(QUARANTINE_SIGNALS));
  }

  const prefixes = {
    "path-error": CLAUDE_PATH_FAULTS,
    "missing-path": MISSING_PATH_ERRORS,
    "non-path-error": NON_PATH_ERRORS,
  }[errorKind];
  const prefix = tc.draw(sampledFrom<string>(prefixes));

  return `${prefix} '${path}'`;
}

type ClaudeEvidenceContext = {
  readonly claudeInstalled: boolean;
  readonly isClaudePath: boolean;
  readonly pathKind: PathKind;
  readonly errorKind: ErrorKind;
  readonly expectsClaude: boolean;
};

const CLAUDE_EVIDENCE_HITS: ReadonlyArray<
  readonly [ClaudeEvidenceReach, (context: ClaudeEvidenceContext) => boolean]
> = [
  [
    "claude-path-error",
    ({ claudeInstalled, isClaudePath, errorKind }) =>
      claudeInstalled && isClaudePath && errorKind === "path-error",
  ],
  [
    "claude-missing-path-unattributed",
    ({ claudeInstalled, isClaudePath, errorKind }) =>
      claudeInstalled && isClaudePath && errorKind === "missing-path",
  ],
  [
    "claude-non-path-unattributed",
    ({ claudeInstalled, isClaudePath, errorKind }) =>
      claudeInstalled && isClaudePath && errorKind === "non-path-error",
  ],
  [
    "quarantine-signal",
    ({ claudeInstalled, errorKind }) => claudeInstalled && errorKind === "quarantine-signal",
  ],
  ["quarantine-report", ({ claudeInstalled }) => claudeInstalled],
  ["claude-uninstalled", ({ claudeInstalled }) => !claudeInstalled],
  [
    "pi-session-unattributed",
    ({ expectsClaude, pathKind, errorKind }) =>
      !expectsClaude && pathKind === "pi-session" && errorKind !== "quarantine-signal",
  ],
];

const CLAUDE_PATHS: ReadonlySet<PathKind> = new Set([
  "tmp-claude",
  "private-tmp-claude",
  "claude-project",
]);

function recordClaudeEvidenceHits(
  hit: Hit<ClaudeEvidenceReach>,
  context: ClaudeEvidenceContext,
): void {
  for (const [label, matches] of CLAUDE_EVIDENCE_HITS) {
    if (matches(context)) {
      hit(label);
    }
  }
}

function expectedClaudeSignal(
  claudeInstalled: boolean,
  isClaudePath: boolean,
  pathKind: PathKind,
  errorKind: ErrorKind,
) {
  const expectsClaude =
    claudeInstalled &&
    (errorKind === "quarantine-signal" || (isClaudePath && errorKind === "path-error"));

  const expectsPiPath =
    !expectsClaude && pathKind === "pi-session" && errorKind !== "quarantine-signal";

  return {
    expectsClaude,
    owner: expectsClaude ? "pi-claude" : "unattributed",
    evidence: expectsPiPath ? "pi-path" : undefined,
  };
}

function claudeAttributionFixture(claudeInstalled: boolean) {
  return createAttribution(
    {
      getAllTools: () => [
        { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
        { name: "edit", sourceInfo: { path: "builtin:edit", source: "builtin" } },
      ],
    },
    {
      packagesDir,
      agentDir: "/fixture/agent",
      home: "/fixture",
      ownPackages: claudeInstalled ? ["pi-claude", "pi-skills"] : ["pi-skills"],
    },
  );
}

function checkClaudeEvidence(tc: TestCase, hit: Hit<ClaudeEvidenceReach>) {
  const claudeInstalled = tc.draw(booleans(), "pi-claude installed");
  const pathKind = tc.draw(sampledFrom(PATH_KINDS), "path kind");
  const errorKind = tc.draw(sampledFrom(ERROR_KINDS), "error kind");
  const n = tc.draw(integers({ minValue: 1, maxValue: 999 }), "suffix");
  const text = buildErrorText(tc, errorKind, pathSample(pathKind, n));
  const owners = claudeAttributionFixture(claudeInstalled);
  const isClaudePath = CLAUDE_PATHS.has(pathKind);
  const expected = expectedClaudeSignal(claudeInstalled, isClaudePath, pathKind, errorKind);
  const signalResult = owners.forSignal("bash", text);

  expect(signalResult.owner).toBe(expected.owner);
  expect(signalResult.evidence).toBe(expected.evidence);

  const reportNamesClaude =
    errorKind === "quarantine-signal" || (isClaudePath && errorKind !== "non-path-error");
  expect(owners.forReport("pi", text, true).owner).toBe(
    claudeInstalled && reportNamesClaude ? "pi-claude" : "unattributed",
  );

  const quarantineComponent = tc.draw(sampledFrom(QUARANTINE_COMPONENTS));
  expect(owners.forReport("pi", quarantineComponent, true).owner).toBe(
    claudeInstalled ? "pi-claude" : "unattributed",
  );

  recordClaudeEvidenceHits(hit, {
    claudeInstalled,
    isClaudePath,
    pathKind,
    errorKind,
    expectsClaude: expected.expectsClaude,
  });
}

const CLAUDE_LINE_BREAKS = ["\n", "\r\n", "\r", "\u2028", "\u2029"] as const;

function checkClaudePathLine(tc: TestCase, hit: Hit<(typeof CLAUDE_LINE_BREAKS)[number]>) {
  const lineBreak = tc.draw(sampledFrom(CLAUDE_LINE_BREAKS), "line break");
  const pathKind = tc.draw(sampledFrom([...CLAUDE_PATHS]), "Claude path kind");
  const n = tc.draw(integers({ minValue: 1, maxValue: 999 }), "path suffix");
  const path = pathSample(pathKind, n);
  const error = tc.draw(sampledFrom(CLAUDE_PATH_FAULTS), "path error");
  const filler = tc.draw(
    arrays(sampledFrom(["Traceback:", "  inspect()", "", "make: *** Error 2"]), { maxSize: 6 }),
    "filler lines",
  );
  const owners = claudeAttributionFixture(true);
  const sameLine = [...filler, `${error} '${path}'`].join(lineBreak);
  const differentLines = [error, ...filler, `'${path}'`].join(lineBreak);

  expect(owners.forSignal("bash", sameLine).owner).toBe("pi-claude");
  expect(owners.forReport("pi", sameLine, true).owner).toBe("pi-claude");
  expect(owners.forSignal("bash", differentLines).owner).toBe("unattributed");
  expect(owners.forReport("pi", differentLines, true).owner).toBe("unattributed");
  hit(lineBreak);
}

describe("owner properties", () => {
  test("requires Claude paths and path errors on the same line for signals and reports", async () =>
    reachRun(propertySettings(), CLAUDE_LINE_BREAKS, checkClaudePathLine));

  test("uses explicit command syntax and lets registered ownership beat Claude evidence", async () =>
    reachRun(propertySettings(), sourceCases, checkOwner));

  test("attributes Claude path errors and quarantine notices without catching non-path scratchpad errors", async () =>
    reachRun(propertySettings(200), CLAUDE_EVIDENCE_REACH, checkClaudeEvidence));

  test(
    "checks every distinct named session path before stamping a signal",
    async () => reachRun(propertySettings(), pathCases, checkPaths),
    propertyTimeout(5000),
  );

  test("does not mistake a sessions-old sibling for a Pi sessions path", () => {
    const settings = { packagesDir, agentDir: "/fixture/agent", home: "/fixture", ownPackages: [] };
    const owners = createAttribution({ getAllTools: () => [] }, settings);
    expect(owners.piPathsIn("Read failed '/fixture/agent/sessions-old/x'")).toStrictEqual([]);
  });
});
