import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import process from "node:process";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import {
  isBelowMinimumClaudeCode,
  MIN_CLAUDE_CODE_VERSION,
  resolveClaudeExecutable,
  tooOldClaudeCode,
} from "../sdk/claude-executable";
import { SdkQueryError } from "../sdk/errors";
import { createClaudeAgentSdkRunner } from "../sdk/runner";
import { drain, requestFixture, resultMessage, sonnet, textDelta } from "./fixtures";

const candidates = ["executable", "non-executable", "directory", "missing", "symlink"] as const;
type Candidate = (typeof candidates)[number];

function populate(path: string, kind: Candidate, target: string) {
  const create = {
    executable: () => {
      writeFileSync(path, "offline executable fixture");
      chmodSync(path, 0o700);
    },
    "non-executable": () => {
      writeFileSync(path, "offline non-executable fixture");
      chmodSync(path, 0o600);
    },
    directory: () => {
      mkdirSync(path);
    },
    missing: () => undefined,
    symlink: () => {
      symlinkSync(target, path);
    },
  };
  create[kind]();
}

const executableCases = [
  "bad override",
  "valid override",
  "later PATH entry",
  "competing extensions",
  "empty PATH",
] as const;
type ExecutableCase = (typeof executableCases)[number];

function drawCandidates(tc: TestCase) {
  const scenario = tc.draw(sampledFrom(executableCases), "search scenario");
  const world = tc.draw(sampledFrom(["darwin", "win32"] as const), "resolver platform");
  const flipPath = tc.draw(booleans(), "reverse physical directory order");
  const flipExtensions = tc.draw(booleans(), "reverse extension order");
  const platform = scenario === "competing extensions" ? "win32" : world;
  const extensions = flipExtensions ? ["claude.cmd", "claude.exe"] : ["claude.exe", "claude.cmd"];
  const names = platform === "darwin" ? ["claude"] : extensions;
  const rejected =
    platform === "win32"
      ? (["directory", "missing"] as const)
      : (["directory", "missing", "non-executable"] as const);
  const invalid = tc.draw(sampledFrom(rejected), "non-runnable candidate");
  const valid = tc.draw(sampledFrom(["executable", "symlink"] as const), "runnable candidate");
  const first: Candidate = scenario === "later PATH entry" ? invalid : valid;
  return { scenario, platform, flipPath, names, first, invalid, valid };
}

function executable(kind: Candidate, platform: "darwin" | "win32") {
  return (
    kind === "executable" ||
    kind === "symlink" ||
    (kind === "non-executable" && platform === "win32")
  );
}

function candidateMatrix(
  tc: TestCase,
  { names, scenario, first, invalid, valid }: ReturnType<typeof drawCandidates>,
) {
  const noise = tc.draw(sampledFrom(candidates), "alternate candidate");
  const alternate: Record<ExecutableCase, Candidate> = {
    "competing extensions": valid,
    "later PATH entry": invalid,
    "empty PATH": noise,
    "valid override": noise,
    "bad override": noise,
  };
  return [
    [first, alternate[scenario]].slice(0, names.length),
    [valid, noise].slice(0, names.length),
  ];
}

function assertCandidateSearch(tc: TestCase, hit: (label: ExecutableCase) => void) {
  const input = drawCandidates(tc);
  const rows = candidateMatrix(tc, input);
  const root = mkdtempSync(join(tmpdir(), "claude-search-property-"));
  try {
    checkCandidateSearch(root, input, rows);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  hit(input.scenario);
}

function checkCandidateSearch(
  root: string,
  { names, scenario, platform, flipPath, valid, invalid }: ReturnType<typeof drawCandidates>,
  rows: ReadonlyArray<ReadonlyArray<Candidate>>,
) {
  const target = join(root, "target");
  populate(target, "executable", target);
  const dirs = (flipPath ? ["b", "a"] : ["a", "b"]).map((name) => join(root, name));
  const ordered = dirs.flatMap((dir, row) => {
    mkdirSync(dir);
    return names.map((name, col) => {
      const path = join(dir, name);
      const kind = rows[row]?.[col] ?? "missing";
      populate(path, kind, target);
      return { path, kind };
    });
  });
  const overrides: Partial<Record<ExecutableCase, Candidate>> = {
    "valid override": valid,
    "bad override": invalid,
  };
  const override = overrides[scenario];
  const custom = join(root, "override");
  populate(custom, override ?? "missing", target);
  const found = ordered.find(({ kind }) => executable(kind, platform));
  const expected = {
    "empty PATH": undefined,
    "valid override": custom,
    "bad override": undefined,
    "later PATH entry": found?.path,
    "competing extensions": found?.path,
  }[scenario];
  assert.equal(
    resolveClaudeExecutable(
      {
        PATH: scenario === "empty PATH" ? "" : ["", ...dirs, ""].join(delimiter),
        PATHEXT: names.map((name) => name.slice(6).toUpperCase()).join(";"),
        PI_CLAUDE_PATH: override === undefined ? "   " : ` ${custom} `,
      },
      platform,
    ),
    expected,
  );
}

const versionKinds = [
  "older major",
  "older minor",
  "older patch",
  "floor",
  "newer major",
  "newer minor",
  "newer patch",
  "malformed",
  "unsafe",
] as const;
const initKinds = ["init", "other subtype", "other type", "non-string version"] as const;
const includeTrailingVersionText = false;

function drawVersion(tc: TestCase) {
  const kind = tc.draw(sampledFrom(versionKinds), "version class");
  const [major = 0, minor = 0, patch = 0] = MIN_CLAUDE_CODE_VERSION.split(".").map(Number);
  const extra = tc.draw(integers({ minValue: 1, maxValue: 2000 }), "version distance");
  const padded = tc.draw(booleans(), "leading zeroes");
  const fromTuple = (parts: ReadonlyArray<number>) =>
    parts.map((part) => (padded ? `0${part}` : `${part}`)).join(".");
  const numeric = {
    "older major": [major - 1, minor + extra, patch + extra],
    "older minor": [major, minor - 1, patch + extra],
    "older patch": [major, minor, Math.max(0, patch - extra)],
    floor: [major, minor, patch],
    "newer major": [major + extra, 0, 0],
    "newer minor": [major, minor + extra, 0],
    "newer patch": [major, minor, patch + extra],
    unsafe: [0, Number.MAX_SAFE_INTEGER + 1, 0],
    malformed: [],
  }[kind];
  const core = kind === "malformed" ? `${major}.${minor}` : fromTuple(numeric);
  return {
    kind,
    old: kind.startsWith("older"),
    version: includeTrailingVersionText ? `${core} trailing text` : core,
    numericVersion: numeric.join("."),
  };
}

async function checkRunnerInit(message: unknown, rejected: string | undefined) {
  const run = createClaudeAgentSdkRunner({
    claudeExecutable: "/offline/claude",
    sdkEnvironment: {},
    async *runSdkQuery() {
      yield message;
      yield textDelta("later text");
      yield resultMessage();
    },
  });
  const events = await drain(run(requestFixture(), sonnet, {}));
  const terminal = events.at(-1);
  if (rejected === undefined) {
    assert.equal(terminal?.type, "done");
    assert.ok(events.some((event) => event.type === "text_delta" && event.text === "later text"));
    return;
  }
  assert.equal(terminal?.type, "failed");
  assert.ok(terminal.error instanceof SdkQueryError);
  assert.deepEqual(terminal.error.reason, { _tag: "ClaudeCodeTooOld", version: rejected });
  assert.ok(!events.some((event) => event.type === "text_delta"));
}

const versionReach = [
  "init floor",
  "ignored old",
  "reject old",
  ...versionKinds,
  ...initKinds,
] as const;

function markVersionReach(
  kind: (typeof versionKinds)[number],
  event: (typeof initKinds)[number],
  old: boolean,
  rejected: string | undefined,
  hit: (label: (typeof versionReach)[number]) => void,
) {
  hit(kind);
  hit(event);
  if (old) {
    hit(rejected === undefined ? "ignored old" : "reject old");
  }
  if (kind === "floor" && event === "init") {
    hit("init floor");
  }
}

async function checkVersion(tc: TestCase, hit: (label: (typeof versionReach)[number]) => void) {
  const { kind, old, version, numericVersion } = drawVersion(tc);
  const event = tc.draw(sampledFrom(initKinds), "SDK message class");
  const message = {
    type: event === "other type" ? "progress" : "system",
    subtype: event === "other subtype" ? "status" : "init",
    claude_code_version: event === "non-string version" ? 2 : version,
  };
  const rejected = old && event === "init" ? numericVersion : undefined;
  assert.equal(isBelowMinimumClaudeCode(version), old);
  assert.equal(tooOldClaudeCode(message), rejected);
  await checkRunnerInit(message, rejected);
  markVersionReach(kind, event, old, rejected, hit);
}

describe("Claude executable and minimum-version properties", () => {
  test.skipIf(process.platform === "win32")(
    "honours ordered executable search on POSIX fixtures and injected Windows routing",
    async () => {
      await reachRun(propertySettings(90), executableCases, (tc, hit) => {
        assertCandidateSearch(tc, hit);
      });
    },
  );

  test("rejects only old init versions before later text, comparing major and minor before patch", async () => {
    await reachRun(propertySettings(90), versionReach, checkVersion);
  });
});
