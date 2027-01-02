import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { cwd } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { createAttribution } from "../owner.ts";
import { ownPackages } from "../packages.ts";
import { builtin } from "./support/index.ts";

const settings = {
  packagesDir: "/fixture/packages",
  ownPackages: ["pi-claude", "pi-skills"],
  home: "/home/u",
  agentDir: "/home/u/.pi/agent",
};
const builtins = { getAllTools: () => [builtin("read"), builtin("bash")] };
const owner = createAttribution(builtins, settings);
const unowned = { owner: "unattributed" };
const claude = { owner: "pi-claude" };
const piPath = { owner: "unattributed", evidence: "pi-path" };

describe("owner attribution", () => {
  test.each([
    [
      "own package",
      "/fixture/packages/pi-skills/nested/0.ts",
      "pi-skills",
      "pi-skills",
      "pi-skills",
    ],
    [
      "lookalike root",
      "/fixture/packages-old/pi-skills/nested/0.ts",
      "unattributed",
      "pi-claude",
      "unattributed",
    ],
    ["relative path", "pi-skills/nested/0.ts", "unattributed", "pi-claude", "unattributed"],
    [
      "lookalike package",
      "/fixture/packages/pi-skills-extra/nested/0.ts",
      "unattributed",
      "pi-claude",
      "unattributed",
    ],
    [
      "foreign namesake",
      "/elsewhere/pi-claude/index.ts",
      "unattributed",
      "pi-claude",
      "unattributed",
    ],
  ])("registered source precedence for %s", (_, path, ordinary, fault, offline) => {
    const sources = {
      getAllTools: () => [{ name: "exact", sourceInfo: { path, source: "extension" } }],
    };
    const enabled = createAttribution(sources, settings);
    const disabled = createAttribution(sources, { ...settings, ownPackages: ["pi-skills"] });
    expect(enabled.forSignal("exact", "make: *** [all] Error 2")).toStrictEqual({
      owner: ordinary,
    });
    expect(
      enabled.forSignal("exact", "Could not find edits[0] in /tmp/claude-0/scratchpad/file"),
    ).toStrictEqual({ owner: ordinary });
    expect(enabled.forSignal("exact", "EACCES: /tmp/claude-0/scratchpad/file")).toStrictEqual({
      owner: fault,
    });
    expect(disabled.forSignal("exact", "EACCES: /tmp/claude-0/scratchpad/file")).toStrictEqual({
      owner: offline,
    });
    expect(enabled.forSignal("Exact", "make: *** [all] Error 2")).toStrictEqual(unowned);
  });

  test("rejects relative tool provenance even when it resolves inside a known package", () => {
    const packagesDir = join(cwd(), "packages");
    const path = relative(cwd(), join(packagesDir, "pi-skills", "index.ts"));
    const sources = {
      getAllTools: () => [{ name: "relative", sourceInfo: { path, source: "extension" } }],
    };
    const resolver = createAttribution(sources, { ...settings, packagesDir });
    expect(resolver.forSignal("relative", "Tool execution failed")).toStrictEqual(unowned);
  });

  test("does not claim a sibling directory even if its relative prefix is allowlisted", () => {
    const sources = {
      getAllTools: () => [
        { name: "foreign", sourceInfo: { path: "/fixture/neighbor/tool.ts", source: "extension" } },
      ],
    };
    const resolver = createAttribution(sources, { ...settings, ownPackages: [".."] });
    expect(resolver.forSignal("foreign", "Tool execution failed")).toStrictEqual(unowned);
  });

  test("does not claim a package of the same name in a folder beside ours", () => {
    const path = "/fixture/neighbor/pi-skills/index.ts";
    const sources = {
      getAllTools: () => [{ name: "foreign", sourceInfo: { path, source: "extension" } }],
    };
    const resolver = createAttribution(sources, settings);
    expect(resolver.forSignal("foreign", "Tool execution failed")).toStrictEqual(unowned);
  });

  test("does not treat half of a Unicode character as the configured Claude project prefix", () => {
    const resolver = createAttribution(builtins, { ...settings, home: "/home/\uD83D" });
    expect(resolver.forSignal("bash", "EACCES: /private/projects/-home-😀/tool.ts")).toStrictEqual(
      unowned,
    );
  });

  test("recognizes rejected Claude calls without child registration only when allowlisted", () => {
    const name = "pi_claude_sdk_validation_error";
    const empty = { getAllTools: () => [] };
    const error = "Tool pi_claude_sdk_validation_error not found";
    expect(createAttribution(empty, settings).forSignal(name, error)).toStrictEqual(claude);
    expect(
      createAttribution(empty, { ...settings, ownPackages: [] }).forSignal(name, error),
    ).toStrictEqual(unowned);
    const registered = {
      getAllTools: () => [
        { name, sourceInfo: { path: "/fixture/packages/pi-claude/index.ts", source: "extension" } },
      ],
    };
    expect(
      createAttribution(registered, settings).forSignal(
        name,
        "The SDK tried to call an undeclared tool.",
      ),
    ).toStrictEqual(claude);
  });

  test("a call Pi refused before the tool ran is not charged to the tool's package", () => {
    const sources = {
      getAllTools: () => [
        {
          name: "skills__list",
          sourceInfo: { path: "/fixture/packages/pi-skills/index.ts", source: "extension" },
        },
      ],
    };
    const { forSignal } = createAttribution(sources, settings);
    const refused =
      "Tool skills__list is not available as a direct tool call: call it from a codemode script, as `await tools.skills__list(args)`";
    expect(forSignal("skills__list", refused)).toStrictEqual(unowned);
    expect(forSignal("skills__list", "Tool skills__list not found")).toStrictEqual(unowned);
    for (const ownFailure of [
      "Skill not found",
      "Tool other not found",
      "Tool skills__list not found in the saved list",
      `Listing failed: ${refused}`,
    ]) {
      expect(forSignal("skills__list", ownFailure)).toStrictEqual({ owner: "pi-skills" });
    }
  });

  test.each([
    [
      "editing",
      "Could not find edits[2] in /private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/draft.md",
      unowned,
      unowned,
    ],
    [
      "ambiguous edit",
      "Found multiple occurrences in /tmp/claude-501/x/scratchpad/draft.md",
      unowned,
      unowned,
    ],
    [
      "lint",
      "/private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/check.py:12:4: S603 subprocess call",
      unowned,
      unowned,
    ],
    [
      "traceback",
      'Traceback (most recent call last): File "/private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/run.py", line 1, in <module>',
      unowned,
      unowned,
    ],
    ["make", "make: *** [/tmp/claude-501/x/scratchpad/target] Error 2", unowned, unowned],
    [
      "missing transcript file",
      "cat: /tmp/pi-claude-1000/0123456789abcdef0123456789abcdef/out: No such file or directory",
      unowned,
      claude,
    ],
    [
      "missing scratch file",
      "ENOENT: no such file or directory, access '/tmp/claude-501/-home-u-dev-x/abc/scratchpad/a.md'",
      unowned,
      claude,
    ],
    [
      "transcript permission",
      "cat: /tmp/pi-claude-1000/0123456789abcdef0123456789abcdef/out: Permission denied",
      claude,
      claude,
    ],
    [
      "long socket",
      "error connecting to /private/tmp/claude-501/-home-u-dev-x/abc/scratchpad/t.sock (File name too long)",
      claude,
      claude,
    ],
    ["project predicate", "find: unknown predicate `-home-u-dev-x'", claude, claude],
    [
      "platform transcript",
      "EACCES: /private/var/tmp/pi-claude-501/abcdef0123456789abcdef0123456789/tmux.sock",
      claude,
      claude,
    ],
    ["fake transcript", "EACCES: /tmp/pi-claude-501/not-a-transcript/missing", unowned, unowned],
    [
      "uppercase transcript",
      "EACCES: /tmp/pi-claude-501/ABCDEF0123456789abcdef0123456789/tmux.sock",
      unowned,
      unowned,
    ],
    [
      "transcript ID followed by another character",
      "EACCES: /tmp/pi-claude-1000/0123456789abcdef0123456789abcdefx",
      unowned,
      unowned,
    ],
    ["unrelated path", "EACCES: /var/project/item", unowned, unowned],
    ["not a Claude project", "invalid option '--home-u-dev-x--'", piPath, piPath],
    ...["EPERM", "ENAMETOOLONG", "EROFS", "unrecognized option", "invalid option"].map(
      (text) => [text, `${text}: /tmp/claude-7/item`, claude, claude] as const,
    ),
    ...[
      "ENOTDIR",
      "EISDIR",
      "cannot access",
      "cannot open",
      "cannot stat",
      "cannot remove",
      "cannot create",
      "does not exist",
      "was deleted and no longer existed",
      "no longer exists",
    ].map((text) => [text, `${text}: /tmp/claude-8/item`, unowned, claude] as const),
  ] as const)(
    "separates automatic faults and reported path diagnostics for %s",
    (_, text, signal, report) => {
      expect(owner.forSignal("bash", text)).toStrictEqual(signal);
      expect(owner.forReport("pi", text, true)).toStrictEqual(report);
    },
  );

  test.each([
    ["LF", "\n", "EACCES: permission denied", "'/tmp/claude-1/-fixture-dev/scratchpad/f.txt'"],
    ["CRLF", "\r\n", "File name too long", "/private/tmp/claude-12/project/scratchpad/t.sock"],
    ["CR", "\r", "unknown predicate", "'-home-u-project'"],
    ["line separator", "\u2028", "unrecognized option", "'-home-u-project'"],
    [
      "paragraph separator",
      "\u2029",
      "invalid option",
      "/tmp/claude-987/project/scratchpad/t.sock",
    ],
  ])("requires path and diagnostic on the same line across %s", (_, separator, fault, path) => {
    for (const text of [
      `${fault}${separator}${path}`,
      [fault, "", "Traceback:", "inspect", "make: Error 2", path].join(separator),
    ]) {
      expect(owner.forSignal("bash", text)).toStrictEqual(unowned);
      expect(owner.forReport("pi", text, true)).toStrictEqual(unowned);
    }
    expect(owner.forSignal("bash", `${fault} ${path}`)).toStrictEqual(claude);
    expect(owner.forReport("pi", `${fault} ${path}`, true)).toStrictEqual(claude);
  });

  test("keeps the historical split ENOENT unowned but accepts an inline missing-path report", () => {
    expect(
      owner.forReport(
        "pi",
        "ENOENT: no such file or directory\n'/tmp/claude-1/-fixture-dev/scratchpad/f.txt'",
        true,
      ),
    ).toStrictEqual(unowned);
    expect(
      owner.forReport(
        "pi",
        "ENOENT: no such file or directory '/tmp/claude-1/-fixture-dev/scratchpad/f.txt'",
        true,
      ),
    ).toStrictEqual(claude);
  });

  const notice =
    "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters).]";
  const output = `${notice}\n\nCommand exited with code 1`;
  const base64 =
    "[Base64-like bash output quarantined and kept out of context (9,000 characters). Use metadata.]";
  test.each([
    ["without structured output", "bash", notice, undefined, claude],
    ["with matching structured output", "bash", output, { output }, claude],
    [
      "base64 with advice and timeout",
      "bash",
      `${base64}\n\nCommand timed out after 1 seconds`,
      undefined,
      claude,
    ],
    ["abort", "bash", `${notice}\n\nCommand aborted`, undefined, claude],
    [
      "termination",
      "bash",
      `${notice}\n\nCommand terminated without an exit code`,
      undefined,
      claude,
    ],
    [
      "embedded exit status",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters; exit code 1 (0.2s)).]",
      undefined,
      claude,
    ],
    [
      "fractional exit code",
      "bash",
      "[Base64-like bash output quarantined by pi-claude and kept out of context (8,192 characters; exit code 1.5 (0.2s)).]",
      undefined,
      claude,
    ],
    [
      "extreme exit code and time",
      "bash",
      "[Base64-like bash output quarantined by pi-claude and kept out of context (8,192 characters; exit code 1e+21 (Infinitys)).]",
      undefined,
      claude,
    ],
    [
      "four plain count digits and signed fractional scientific notation",
      "bash",
      "[Base64-like bash output quarantined and kept out of context (1234 characters; exit code -123.456e+78 (-98.765e-43s)).]",
      undefined,
      claude,
    ],
    [
      "large positive exponent in elapsed time",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters; exit code 0 (1e+21s)).]",
      undefined,
      claude,
    ],
    [
      "two comma groups and integer duration",
      "bash",
      "[Binary-like bash output quarantined and kept out of context (1,234,567 characters; exit code 14 (26s)).]",
      undefined,
      claude,
    ],
    [
      "exit status without an elapsed time",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters; exit code NaN).]",
      undefined,
      claude,
    ],
    ["partial notice", "bash", `Comment quoting ${notice}`, undefined, unowned],
    [
      "punctuation instead of numbers",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (, characters; exit code 1 (e+s)).]",
      undefined,
      unowned,
    ],
    [
      "text instead of a character count",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (not a count).]",
      undefined,
      unowned,
    ],
    [
      "text instead of an exit code",
      "bash",
      "[Binary-like bash output quarantined by pi-claude and kept out of context (5,000 characters; exit code none).]",
      undefined,
      unowned,
    ],
    ["echoed notice", "bash", output, { output: notice }, unowned],
    ["wrong structured type", "bash", notice, { output: 42 }, unowned],
    ["null structured result", "bash", notice, null, unowned],
    ["multiple status lines", "bash", `${output}\nCommand aborted`, undefined, unowned],
    [
      "quoted notice",
      "bash",
      'AssertionError: expected "binary-like bash output quarantined by pi-claude"',
      undefined,
      unowned,
    ],
    [
      "quoted advice",
      "bash",
      'src.ts:42: "Bash output safety: use metadata."\ngrep: missing.ts: No such file or directory',
      undefined,
      unowned,
    ],
    ["non-bash notice", "read", notice, undefined, unowned],
  ] as const)("checks quarantine provenance for %s", (_, tool, text, structured, expected) => {
    expect(owner.forSignal(tool, text, structured)).toStrictEqual(expected);
    expect(
      createAttribution(builtins, { ...settings, ownPackages: [] }).forSignal(
        tool,
        text,
        structured,
      ),
    ).toStrictEqual(unowned);
  });

  test("uses explicit report ownership before applying Claude diagnostic fallback", () => {
    const actual = "/tmp/claude-501/x/scratchpad/a: ENOENT";
    expect(owner.forReport("pi-skills", actual, false)).toStrictEqual({ owner: "pi-skills" });
    for (const area of [
      "pi-subagents",
      "pi",
      "instructions",
      "environment",
      "mcp:exa",
      "pi-outside-1",
    ]) {
      expect(
        owner.forReport(
          area,
          "Could not find edits[0] in /tmp/claude-501/x/scratchpad/a.md",
          false,
        ),
      ).toStrictEqual(unowned);
      expect(owner.forReport(area, actual, false)).toStrictEqual(claude);
    }
    const disabled = createAttribution(builtins, { ...settings, ownPackages: ["pi-skills"] });
    expect(disabled.forSignal("bash", "EACCES: /tmp/claude-501/x/scratchpad/a")).toStrictEqual(
      unowned,
    );
    expect(disabled.forReport("pi", actual, true)).toStrictEqual(unowned);
  });

  test.each([
    "A Bombadil run returned only a binary-like bash output quarantined notice",
    "Bash output quarantine hid the diagnostics",
    "functions.bash output safety",
    "bash output safety filter",
    "quarantined by pi-claude",
  ])("attributes reported actual prose: %s", (actual) => {
    expect(owner.forReport("pi-outside-1", actual, false)).toStrictEqual(claude);
  });

  test.each([
    ["Read failed '/fixture/agent/sessions-old/x'", []],
    ["Read failed '/home/u/.pi/agent/sessions-other/x'", []],
    ["/home/u/.pi/agent/sessions/../auth.json", []],
    ["ENOENT: /elsewhere/home/u/.pi/agent/sessions/x.jsonl", []],
    ["ENOENT: ~/home/u/.pi/agent/sessions/x.jsonl", []],
    ["ENOENT: /elsewhere/~/.pi/agent/sessions/x.jsonl", []],
    ["ENOENT: /backup/home/u/.pi/agent/sessions/--home-u-dev-x--/a.jsonl", []],
    ["ENOENT: ~/backup/--home-u-dev-x--/a.jsonl", []],
    ["ENOENT: sessions/--home-u-dev-x--/a.jsonl", ["/home/u/.pi/agent/sessions/--home-u-dev-x--"]],
    ["--session=/home/u/.pi/agent/sessions/x.jsonl", ["/home/u/.pi/agent/sessions/x.jsonl"]],
    ["file:///home/u/.pi/agent/sessions/x.jsonl", ["/home/u/.pi/agent/sessions/x.jsonl"]],
    ["ls: cannot access ‘/home/u/.pi/agent/sessions/x ’", ["/home/u/.pi/agent/sessions/x"]],
    ["file://localhost/home/u/.pi/agent/sessions/x", ["/home/u/.pi/agent/sessions/x"]],
    [
      "/home/u/.pi/agent/sessions/x:/home/u/.pi/agent/sessions/y",
      ["/home/u/.pi/agent/sessions/x", "/home/u/.pi/agent/sessions/y"],
    ],
    ["ENOENT: /home/u/.pi/agent/sessions/x.jsonl.", ["/home/u/.pi/agent/sessions/x.jsonl"]],
    ["ENOENT: /home/u/.pi/agent/sessions/x.jsonl...", ["/home/u/.pi/agent/sessions/x.jsonl"]],
    ["ENOENT: --home-u-=/tmp/item;--", []],
    [
      "ls: cannot access '~/.pi/agent/sessions/x': Permission denied",
      ["/home/u/.pi/agent/sessions/x"],
    ],
    ["ls: unrecognized option '--home-u-dev-x--'", ["/home/u/.pi/agent/sessions/--home-u-dev-x--"]],
    [
      "EACCES: /home/u/.pi/agent/sessions/--home-u-dev-x--/a.jsonl",
      [
        "/home/u/.pi/agent/sessions/--home-u-dev-x--/a.jsonl",
        "/home/u/.pi/agent/sessions/--home-u-dev-x--",
      ],
    ],
    [
      "--home-u-dev-x-- ~/.pi/agent/sessions/x /home/u/.pi/agent/sessions/x:",
      ["/home/u/.pi/agent/sessions/x", "/home/u/.pi/agent/sessions/--home-u-dev-x--"],
    ],
    ["ls /home/u/.pi/agent/sessions", ["/home/u/.pi/agent/sessions"]],
    ["ENOENT: /home/u/.pi/agent/sessions/..x/y", ["/home/u/.pi/agent/sessions/..x/y"]],
    ["ENOENT: /home/u/.pi/agent/sessions/../y", []],
    ["make: *** [all] Error 2", []],
  ] as const)("extracts only bounded Pi session paths from %s", (text, paths) => {
    expect(owner.piPathsIn(text)).toStrictEqual(paths);
  });

  test.each(["/home/u/.pi/agent/sessions", "=/home/u/.pi/agent/sessions", "/--home-u-x--"])(
    "extracts paths from a long run of %s without rescanning it",
    { timeout: 2000 },
    (unit) => {
      expect(owner.piPathsIn(unit.repeat(8000)).length).toBeLessThan(2);
    },
  );

  test("trims long trailing punctuation without rescanning it", { timeout: 2000 }, () => {
    const path = `/home/u/.pi/agent/sessions/x${".".repeat(100_000)}a`;
    expect(owner.piPathsIn(`ENOENT: ${path}`)).toStrictEqual([path]);
  });

  test("does not read a home path as an agent folder outside home", () => {
    const outside = createAttribution(builtins, { ...settings, agentDir: "/srv/agent" });
    expect(outside.piPathsIn("ENOENT: ~/srv/agent/sessions/x.jsonl")).toStrictEqual([]);
    expect(outside.piPathsIn("ENOENT: fallow/item")).toStrictEqual([]);
    expect(outside.piPathsIn("ENOENT: ~ent/sessions/x.jsonl")).toStrictEqual([]);
    expect(outside.piPathsIn("ENOENT: /srv/agent/sessions/x.jsonl")).toStrictEqual([
      "/srv/agent/sessions/x.jsonl",
    ]);
  });

  test("handles external agents and literal encoded homes", () => {
    const external = createAttribution(builtins, { ...settings, agentDir: "/srv/agent" });
    expect(external.piPathsIn("'/srv/agent/sessions/x.jsonl'")).toStrictEqual([
      "/srv/agent/sessions/x.jsonl",
    ]);
    const literal = createAttribution(builtins, { ...settings, home: "/home/u.+" });
    expect(literal.piPathsIn("--home-uXXX-project-- --home-u.+-project--")).toStrictEqual([
      "/home/u/.pi/agent/sessions/--home-u.+-project--",
    ]);
    expect(literal.forSignal("bash", "invalid option '-home-u.+-project'")).toStrictEqual(claude);
    expect(literal.forSignal("bash", "invalid option '-home-uXXX-project'")).toStrictEqual(unowned);
  });

  test("keeps interior separators when encoding a relative home", () => {
    const resolver = createAttribution(builtins, { ...settings, home: "users/team" });
    expect(resolver.piPathsIn("Read failed '--users-team-project--'")).toStrictEqual([
      "/home/u/.pi/agent/sessions/--users-team-project--",
    ]);
  });

  test("limits Pi-path evidence to builtin tool failures and Pi reports", () => {
    const resolver = createAttribution(
      {
        getAllTools: () => [
          ...builtins.getAllTools(),
          { name: "foreign", sourceInfo: { path: "/elsewhere/index.ts", source: "extension" } },
        ],
      },
      settings,
    );
    const text = "EACCES: /home/u/.pi/agent/sessions/f.jsonl";
    expect(resolver.forSignal("read", text)).toStrictEqual(piPath);
    expect(resolver.forSignal("bash", text)).toStrictEqual(piPath);
    expect(resolver.forSignal("foreign", text)).toStrictEqual(unowned);
    expect(resolver.forSignal("missing", text)).toStrictEqual(unowned);
    expect(resolver.forReport("pi", text, true)).toStrictEqual(piPath);
    expect(resolver.forReport("environment", text, false)).toStrictEqual(unowned);
    expect(owner.piPathsIn("Read failed '/fixture/agent/sessions-old/x'")).toStrictEqual([]);
    expect(
      createAttribution(builtins, { ...settings, agentDir: "/fixture/agent" }).piPathsIn(
        "Read failed '/fixture/agent/sessions-old/x'",
      ),
    ).toStrictEqual([]);
  });

  test("inventories immediate pi packages beside the installed feedback package", () => {
    const entries = readdirSync(new URL("../../", import.meta.url));
    const expected = new Set(entries.filter((name) => name.startsWith("pi-")));
    const original = process.cwd();
    let inventory: ReadonlySet<string>;
    try {
      process.chdir(fileURLToPath(new URL(".", import.meta.url)));
      inventory = ownPackages();
    } finally {
      process.chdir(original);
    }
    expect(inventory).toStrictEqual(expected);
    expect([...inventory]).toStrictEqual(
      expect.arrayContaining(["pi-feedback", "pi-claude", "pi-skills"]),
    );
    expect(inventory.has("shared")).toBe(false);
  });
});
