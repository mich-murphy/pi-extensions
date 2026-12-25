import { describe, expect, test } from "vitest";
import { VALIDATION_ERROR_TOOL } from "../../pi-claude/validation-recovery";
import { createAttribution } from "../owner.ts";
import type { OwnerSettings, ToolSource } from "../owner.ts";

const PACKAGES = "/repo/packages";

const tools: ReadonlyArray<ToolSource> = [
  { name: "read", sourceInfo: { path: "builtin:read", source: "builtin" } },
  { name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
  {
    name: "pi_claude_sdk_validation_error",
    sourceInfo: { path: `${PACKAGES}/pi-claude/index.ts`, source: "local" },
  },
  { name: "outside", sourceInfo: { path: "/elsewhere/pi-claude/index.ts", source: "local" } },
  { name: "relative", sourceInfo: { path: "pi-claude/index.ts", source: "local" } },
];

const settings: OwnerSettings = {
  packagesDir: PACKAGES,
  ownPackages: ["pi-claude", "pi-skills"],
  agentDir: "/home/u/.pi/agent",
  home: "/home/u",
};

function attribution(overrides: Partial<OwnerSettings> = {}) {
  return createAttribution({ getAllTools: () => tools }, { ...settings, ...overrides });
}

describe("signal owner", () => {
  test.each([
    [
      "a tool our extension registered",
      "pi_claude_sdk_validation_error",
      "The SDK tried to call an undeclared tool.",
      { owner: "pi-claude" },
    ],
    [
      "a Claude scratch path",
      "bash",
      "error connecting to /private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/t.sock (File name too long)",
      { owner: "pi-claude" },
    ],
    [
      "a Pi scratch file the command could not open",
      "bash",
      "cat: /tmp/pi-claude-1000/0123456789abcdef0123456789abcdef/out: Permission denied",
      { owner: "pi-claude" },
    ],
    [
      "a missing file in the Pi scratch directory",
      "bash",
      "cat: /tmp/pi-claude-1000/0123456789abcdef0123456789abcdef/out: No such file or directory",
      { owner: "unattributed" },
    ],
    [
      "a missing file in a Claude scratchpad",
      "read",
      "ENOENT: no such file or directory, access '/tmp/claude-501/-home-u-dev-x/abc/scratchpad/a.md'",
      { owner: "unattributed" },
    ],
    [
      "a socket in the macOS fallback scratch directory",
      "bash",
      "EACCES: /private/var/tmp/pi-claude-501/abcdef0123456789abcdef0123456789/tmux.sock",
      { owner: "pi-claude" },
    ],
    [
      "an unrelated directory under a similar name",
      "bash",
      "EACCES: /tmp/pi-claude-501/not-a-transcript/missing",
      { owner: "unattributed" },
    ],
    [
      "a path error on a different line from the Claude scratch path",
      "bash",
      "EACCES: permission denied\n'/tmp/claude-1/-fixture-dev/scratchpad/f.txt'",
      { owner: "unattributed" },
    ],
    [
      "a Claude project directory name",
      "bash",
      "find: unknown predicate `-home-u-dev-x'",
      { owner: "pi-claude" },
    ],
    [
      "a pi-claude bash output quarantine notice",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters; exit code 1 (0.2s)).]",
      { owner: "pi-claude" },
    ],
    [
      "an edit mismatch on a file inside a Claude scratchpad",
      "edit",
      "Could not find edits[2] in /private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/draft.md",
      { owner: "unattributed" },
    ],
    [
      "a linter finding on a file inside a Claude scratchpad",
      "bash",
      "/private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/check.py:12:4: S603 subprocess call",
      { owner: "unattributed" },
    ],
    [
      "a Python traceback from a script in a Claude scratchpad",
      "bash",
      'Traceback (most recent call last): File "/private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/run.py", line 1, in <module>',
      { owner: "unattributed" },
    ],
    [
      "Pi's sessions directory",
      "read",
      "ENOENT: /home/u/.pi/agent/sessions/x.jsonl",
      { owner: "unattributed", evidence: "pi-path" },
    ],
    [
      "Pi's sessions directory written from home",
      "bash",
      "ls: cannot access '~/.pi/agent/sessions/x'",
      { owner: "unattributed", evidence: "pi-path" },
    ],
    [
      "a Pi session directory name",
      "bash",
      "ls: unrecognized option '--home-u-dev-x--'",
      { owner: "unattributed", evidence: "pi-path" },
    ],
    [
      "a Pi path from a tool outside Pi",
      "outside",
      "ENOENT: /home/u/.pi/agent/sessions/x.jsonl",
      { owner: "unattributed" },
    ],
    [
      "an unknown tool",
      "missing",
      "ENOENT: /home/u/.pi/agent/sessions/x",
      { owner: "unattributed" },
    ],
    ["a relative source path", "relative", "boom", { owner: "unattributed" }],
    ["an ordinary built-in failure", "bash", "make: *** [all] Error 2", { owner: "unattributed" }],
  ])("attributes %s", (_name, tool, error, expected) => {
    expect(attribution().forSignal(tool, error)).toStrictEqual(expected);
  });

  test("attributes pi-claude's rejected-call tool in a session that did not register it", () => {
    const unregistered = createAttribution({ getAllTools: () => [] }, settings);

    expect(
      unregistered.forSignal(VALIDATION_ERROR_TOOL, `Tool ${VALIDATION_ERROR_TOOL} not found`),
    ).toStrictEqual({ owner: "pi-claude" });
    expect(
      createAttribution(
        { getAllTools: () => [] },
        { ...settings, ownPackages: ["pi-skills"] },
      ).forSignal(VALIDATION_ERROR_TOOL, `Tool ${VALIDATION_ERROR_TOOL} not found`),
    ).toStrictEqual({ owner: "unattributed" });
  });

  test("does not read an agent directory outside home as a home path", () => {
    const owners = attribution({ agentDir: "/srv/agent" });
    expect(owners.forSignal("read", "ENOENT: /srv/agent/sessions/x.jsonl")).toStrictEqual({
      owner: "unattributed",
      evidence: "pi-path",
    });
  });
});

describe("Pi paths named in an error", () => {
  test.each([
    [
      "a path under the sessions directory",
      "ENOENT: /home/u/.pi/agent/sessions/x.jsonl.",
      ["/home/u/.pi/agent/sessions/x.jsonl"],
    ],
    [
      "a path written from home",
      "ls: cannot access '~/.pi/agent/sessions/x': Permission denied",
      ["/home/u/.pi/agent/sessions/x"],
    ],
    [
      "a session directory name",
      "ls: unrecognized option '--home-u-dev-x--'",
      ["/home/u/.pi/agent/sessions/--home-u-dev-x--"],
    ],
    [
      "a session directory inside the sessions path",
      "EACCES: /home/u/.pi/agent/sessions/--home-u-dev-x--/a.jsonl",
      [
        "/home/u/.pi/agent/sessions/--home-u-dev-x--/a.jsonl",
        "/home/u/.pi/agent/sessions/--home-u-dev-x--",
      ],
    ],
    ["no Pi path", "make: *** [all] Error 2", []],
    [
      "a path that leaves the sessions directory",
      "ENOENT: /home/u/.pi/agent/sessions/../auth.json",
      [],
    ],
  ])("lists %s", (_name, text, expected) => {
    expect(attribution().piPathsIn(text)).toStrictEqual(expected);
  });
});

describe("report owner", () => {
  test.each([
    ["an extension package in this repository", "pi-skills", "", { owner: "pi-skills" }],
    ["a package outside this repository", "pi-subagents", "", { owner: "unattributed" }],
    ["instructions", "instructions", "", { owner: "unattributed" }],
    ["the environment", "environment", "", { owner: "unattributed" }],
    ["an MCP server", "mcp:exa", "", { owner: "unattributed" }],
    [
      "Pi with a Pi path",
      "pi",
      "ENOENT: /home/u/.pi/agent/sessions/x",
      { owner: "unattributed", evidence: "pi-path" },
    ],
    [
      "the environment with a Pi path",
      "environment",
      "ENOENT: /home/u/.pi/agent/sessions/x",
      { owner: "unattributed" },
    ],
    [
      "Pi with a Claude path error",
      "pi",
      "/tmp/claude-501/x/scratchpad/a: ENOENT",
      { owner: "pi-claude" },
    ],
    [
      "Pi with a bash output quarantine notice",
      "pi",
      "A Bombadil run returned only a binary-like bash output quarantined notice",
      { owner: "pi-claude" },
    ],
    [
      "a Claude scratchpad without a path error",
      "pi",
      "Could not find edits[0] in /tmp/claude-501/x/scratchpad/a.md",
      { owner: "unattributed" },
    ],
    [
      "an owned package beats Claude evidence",
      "pi-skills",
      "/tmp/claude-501/x/scratchpad/a: ENOENT",
      { owner: "pi-skills" },
    ],
  ])("attributes %s", (_name, area, actual, expected) => {
    expect(attribution().forReport(area, actual, area === "pi")).toStrictEqual(expected);
  });
});
