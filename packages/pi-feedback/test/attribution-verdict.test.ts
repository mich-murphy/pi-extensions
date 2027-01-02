import { describe, expect, test } from "vitest";
import { deriveGroups, groupRecords } from "../queue.ts";
import { isExcluded, isPiCore } from "../verdict.ts";
import { createLedger, report, signal } from "./support/index.ts";

const networkTools = [
  "webfetch",
  "websearch",
  "mcp__exa__web_search_exa",
  "mcp__exa__web_fetch_exa",
  "mcp__parallel__web_search",
  "mcp__parallel__web_fetch",
];
const otherTools = ["bash", "read", "mcp__linear__list_issues", "mcp__exa__web_search_exa_preview"];
const outside = [
  "Request failed (404 Not Found). The site could not find this page.",
  "Request failed (503 Service Unavailable).",
  "Connection refused by learn.microsoft.com",
  "Connection reset by example.com",
  "Connection to example.com timed out",
  "Could not resolve host example.invalid",
  "TLS certificate error for example.com (CERT_HAS_EXPIRED)",
  "Web fetch timed out after 30s; the site may be slow.",
  "getaddrinfo ENOTFOUND example.invalid",
  "Free-tier rate limit on exa. Ask the user to add a key.",
  "Ratelimit reached on exa",
  "HTTP 503 Service Unavailable",
  "429 Too Many Requests",
  "Error fetching URL(s): https://example.com/page.html: CRAWL_NOT_FOUND",
  "Error executing tool web_search: 402: Insufficient credit in account, please check your plan",
  "The page request timed out",
  "connect ECONNREFUSED",
  "connect ETIMEDOUT",
  "getaddrinfo EAI_AGAIN",
  "HTTP 500",
  "HTTP 599",
];
const inside = [
  "Invalid URL. Check it for typos and pass a full http:// or https:// address.",
  "Web fetch failed unexpectedly (an extension bug). Ask the user to report it.",
  "Response too large (5MB limit). Try a smaller or more specific page.",
  "No URL supplied",
  "HTTP 499",
  "HTTP 600",
  "HTTP 5032 is not an HTTP status",
  "vendor error 1429",
  "vendor error 4290",
];
const evidenced = { owner: "unattributed", evidence: "pi-path", pathExisted: true } as const;
const piError = "ls: unrecognized option '--home-u-dev-x--'";
const first = signal(1, "a", { ...evidenced, tool: "bash", error: piError });
const second = signal(2, "b", { ...evidenced, tool: "bash", error: piError });
const third = signal(3, "c", { ...evidenced, tool: "bash", error: piError });
const blockedOutside = signal(4, "c", { ...evidenced, tool: "webfetch", error: "HTTP 503" });

const exitOrder = (excluded: boolean) =>
  excluded ? ["read: other", "bash: test command"] : ["bash: test command", "read: other"];
const exitCounts = (excluded: boolean, ready: boolean) =>
  excluded
    ? { records: 0, excluded: 2, sessions: 0, rank: 0, ready: false }
    : { records: 2, excluded: 0, sessions: 2, rank: 4, ready };

describe("which failures contribute to review", () => {
  test.each([
    ...networkTools.map((tool) => [tool, true] as const),
    ...otherTools.map((tool) => [tool, false] as const),
  ])("matches only exact network tool names: %s", (tool, excluded) => {
    const row = signal(1, "a", {
      tool,
      error: "Error fetching URL(s): https://example.com/page.html: CRAWL_NOT_FOUND",
    });
    expect(isExcluded(row)).toBe(excluded);
    expect(groupRecords([row])).toMatchObject([
      { all: [row], group: { records: Number(!excluded), excluded: Number(excluded) } },
    ]);
  });

  test.each([
    ...outside.map((text) => [text, true] as const),
    ...inside.map((text) => [text, false] as const),
  ])("distinguishes outside web failures from tool failures: %s", (error, expected) => {
    expect(isExcluded(signal(1, "a", { tool: "webfetch", error }))).toBe(expected);
  });

  test("keeps command timeouts and model reports live but preserves excluded parallel evidence", () => {
    const command = signal(1, "a", {
      tool: "bash",
      error: "curl: Could not resolve host example.invalid",
    });
    const read = signal(2, "b", {
      tool: "read",
      error: "Connection refused by learn.microsoft.com",
    });
    const written = report(3, "c", {
      area: "pi-web-tools",
      component: "webfetch",
      actual: "Connection refused by example.com",
    });
    const batch = signal(4, "d", { error: "arbitrary diagnostic", cause: "parallel-batch" });
    expect([command, read, written, batch].map((row) => isExcluded(row))).toStrictEqual([
      false,
      false,
      false,
      true,
    ]);
    expect(groupRecords([batch])).toMatchObject([
      { all: [batch], group: { records: 0, excluded: 1, sessions: 0, rank: 0, ready: false } },
    ]);
  });

  test.each([
    [
      "unanimous",
      "websearch",
      "All search providers failed (exa: rejected (HTTP 503); brave: timed out after 10s)",
      true,
    ],
    [
      "mixed quota",
      "websearch",
      "All search providers failed (exa: rejected (HTTP 429); brave: returned an invalid response)",
      false,
    ],
    ["single inside", "websearch", "All search providers failed (exa: rejected (HTTP 401))", false],
    ["single outside", "websearch", " \nAll search providers failed (exa: ENOTFOUND).\n", true],
    [
      "mixed with whitespace",
      "websearch",
      " \nAll search providers failed (exa: HTTP 503; brave: invalid response).\n",
      false,
    ],
    [
      "quoted prefix",
      "websearch",
      "Logged: All search providers failed (exa: HTTP 503; brave: invalid response)",
      true,
    ],
    [
      "quoted suffix",
      "websearch",
      "All search providers failed (exa: HTTP 503; brave: invalid response) then retried",
      true,
    ],
    [
      "inside first",
      "websearch",
      "All search providers failed (exa: invalid response; brave: HTTP 503; other: timed out)",
      false,
    ],
    [
      "inside middle",
      "websearch",
      "All search providers failed (exa: HTTP 503; brave: invalid response; other: timed out)",
      false,
    ],
    [
      "inside last",
      "websearch",
      "All search providers failed (exa: HTTP 503; brave: timed out; other: invalid response)",
      false,
    ],
    [
      "wrong tool",
      "websearch_preview",
      "All search providers failed (exa: HTTP 503; brave: timed out)",
      false,
    ],
  ] as const)(
    "requires every provider to have an outside failure: %s",
    (_, tool, error, expected) => {
      expect(isExcluded(signal(1, "a", { tool, error }))).toBe(expected);
    },
  );

  test.each([
    ["exact exit", "bash", "unattributed", "Command exited with code 1", true, false],
    [
      "exit after output",
      "bash",
      "unattributed",
      "check failed\n\nCommand exited with code 255",
      true,
      false,
    ],
    ["negative exit", "bash", "unattributed", "Command exited with code -1", true, false],
    ["zero", "bash", "unattributed", "Command exited with code 0", false, false],
    ["leading zero", "bash", "unattributed", "Command exited with code 01", false, false],
    ["inline prose", "bash", "unattributed", "check: Command exited with code 1", false, false],
    [
      "exit not final",
      "bash",
      "unattributed",
      "Command exited with code 1\n\nCommand aborted",
      false,
      false,
    ],
    ["timeout", "bash", "unattributed", "Command timed out after 60 seconds", false, false],
    ["abort", "bash", "unattributed", "Command aborted", false, false],
    [
      "no exit status",
      "bash",
      "unattributed",
      "Command terminated without an exit code",
      false,
      false,
    ],
    ["clipped output", "bash", "unattributed", "check fai…", false, false],
    ["other tool", "read", "unattributed", "Command exited with code 1", false, false],
    ["owned exit", "bash", "pi-claude", "Command exited with code 1", false, true],
  ] as const)(
    "only excludes final nonzero unattributed bash exits: %s",
    (_, tool, owner, error, excluded, ready) => {
      const fingerprint = "bash: test command";
      const check = { tool, owner, error, fingerprint };
      const rows = [signal(1, "a", check), signal(2, "b", check)];
      const other = signal(3, "c", { owner: "unattributed", fingerprint: "read: other" });
      const ordered = deriveGroups([...rows, other]);
      expect(rows.map((row) => isExcluded(row))).toStrictEqual([excluded, excluded]);
      expect(ordered.map((group) => group.fingerprint)).toStrictEqual(exitOrder(excluded));
      expect(ordered.find((group) => group.fingerprint === fingerprint)).toMatchObject(
        exitCounts(excluded, ready),
      );
    },
  );
});

describe("Pi core evidence", () => {
  test.each([
    ["two distinct sessions", [first, second], true],
    ["three distinct sessions", [first, second, third], true],
    ["one session", [first, { ...second, session: "a" }], false],
    ["missing path", [first, { ...second, pathExisted: false }], false],
    ["unmarked signal", [first, signal(2, "b", { owner: "unattributed" })], false],
    [
      "existence without Pi path evidence",
      [first, signal(2, "b", { owner: "unattributed", pathExisted: true })],
      false,
    ],
    ["parallel writer", [first, second, { ...third, cause: "parallel-batch" }], false],
    ["outside service", [first, second, blockedOutside], false],
    [
      "ordinary bash exit",
      [first, second, { ...third, error: "Command exited with code 1" }],
      false,
    ],
    ["no live records", [blockedOutside], false],
    [
      "model reports",
      [
        report(1, "a", {
          ...evidenced,
          component: "read",
          fingerprint: "read: ENOENT",
          actual: "Read failed at /fixture/agent/sessions/thread.jsonl",
        }),
        report(2, "b", {
          ...evidenced,
          component: "read",
          fingerprint: "read: ENOENT",
          actual: "Read failed at /fixture/agent/sessions/thread.jsonl",
        }),
      ],
      false,
    ],
  ] as const)("requires unanimous Pi core evidence: %s", (_, rows, expected) => {
    expect(deriveGroups(rows)).toMatchObject([
      { owner: "unattributed", piCore: expected, ready: false },
    ]);
  });

  test("never treats a group without live records as Pi core", () => {
    expect(isPiCore({ owner: "unattributed", live: [], excluded: [] })).toBe(false);
  });

  test("rejects owned Pi evidence and excluded rows in either candidate list", () => {
    expect(
      deriveGroups([
        { ...first, owner: "pi-claude" },
        { ...second, owner: "pi-claude" },
      ]),
    ).toMatchObject([{ owner: "pi-claude", piCore: false, ready: true }]);
    expect(
      isPiCore({
        owner: "unattributed",
        live: [first, second, blockedOutside],
        excluded: [],
      }),
    ).toBe(false);
    expect(
      isPiCore({
        owner: "unattributed",
        live: [first, second],
        excluded: [blockedOutside],
      }),
    ).toBe(false);
  });
});

describe("installed package review", () => {
  test("keeps installed, legacy, and repo owners apart in queue text and JSON", async () => {
    const ledger = await createLedger();
    const tool = "get_subagent_result";
    const fingerprint = "get_subagent_result: No run with id <id>";
    const owner = "@gotgenes/pi-subagents";
    const ownerDir = "/home/u/.pi/agent/npm/node_modules/@gotgenes/pi-subagents";
    const rows = [
      signal(1, "a", { tool, fingerprint, error: "No run with id feedface1", owner, ownerDir }),
      signal(2, "b", { tool, fingerprint, error: "No run with id feedface2", owner, ownerDir }),
      signal(3, "old", {
        tool,
        fingerprint,
        error: "No run with id feedface3",
        owner: "unattributed",
      }),
      signal(4, "a", { tool, fingerprint, error: "No run with id feedface4" }),
      signal(5, "b", { tool, fingerprint, error: "No run with id feedface5" }),
    ];
    await ledger.writeRows(rows);
    const { events } = await ledger.read();
    const groups = deriveGroups(events);
    expect(groups).toMatchObject([
      { owner: "pi-claude", ownerDir: null, fixedIn: "repo", ready: true, records: 2 },
      { id: "4a6146391d6b", owner, ownerDir, fixedIn: "upstream", ready: true, records: 2 },
      { owner: "unattributed", ownerDir: null, fixedIn: null, ready: false, records: 1 },
    ]);
    const text = await ledger.cli(["queue"]);
    expect(text).toMatchObject({ code: 0, stderr: "" });
    expect(text.stdout).toMatch(/^READY[^\n]*OWNER +FIXED IN +GROUP/u);
    expect(text.stdout).toMatch(/@gotgenes\/pi-subagents +upstream +4a6146391d6b/u);
    const json = await ledger.cli(["queue", "--json"]);
    expect(json).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(json.stdout)).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({
          owner,
          ownerDir,
          fixedIn: "upstream",
          ready: true,
          id: "4a6146391d6b",
        }),
      ]),
    );
  });
});
