import { describe, expect, test } from "vitest";
import { footerStatus, statusSummary, statusText } from "../adapter/presentation.js";
import type { FooterTheme, StatusSnapshot } from "../adapter/presentation.js";
import { outcomeLines } from "../onboarding/menu/progress.js";
import { afterSave, NotActiveError } from "../onboarding/outcome.js";
import { peer } from "./support/frames.js";

const theme: FooterTheme = { fg: (tone, val) => `[${tone}:${val}]` };
const connected = { status: "connected" };
const probing = { machineId: "dev-01", state: "probing", since: 0 } as const;
const up = { machineId: "laptop", state: "up", since: 1_767_258_000_000 } as const;
const down = {
  machineId: "dev-01",
  state: "down",
  since: 1_767_261_600_000,
  nextProbe: 1_767_261_630_000,
} as const;
const blank = { machineId: "  ", state: "down", since: 0 } as const;
const hostile = { machineId: "box\u001b[31m\u009b\u202e", state: "down", since: 0 } as const;

describe("Peers status and setup reports", () => {
  test.each<{
    name: string;
    configured: boolean;
    status?: StatusSnapshot;
    plain?: string;
    styled?: string;
  }>([
    { name: "not configured", configured: false, status: connected },
    {
      name: "setup failed",
      configured: true,
      plain: "peers ✕ setup failed",
      styled: "[dim:peers ][error:✕ setup failed]",
    },
    {
      name: "connected",
      configured: true,
      status: connected,
      plain: "peers ✓",
      styled: "[dim:peers ][success:✓]",
    },
    {
      name: "waiting",
      configured: true,
      status: { ...connected, waiting: true },
      plain: "peers ✓ waiting…",
      styled: "[dim:peers ][success:✓][muted: waiting…]",
    },
    {
      name: "unread beats waiting",
      configured: true,
      status: { ...connected, waiting: true, inboxMessages: 2 },
      plain: "peers ● 2",
      styled: "[dim:peers ][accent:● 2]",
    },
    ...[0, -1, Number.NaN, 1.5].map((inboxMessages) => ({
      name: `unread count ${inboxMessages}`,
      configured: true,
      status: { ...connected, inboxMessages },
      plain: "peers ✓",
      styled: "[dim:peers ][success:✓]",
    })),
    ...["activation_pending", "activation_unconfirmed"].map((status) => ({
      name: status,
      configured: true,
      status: { status, inboxMessages: 2, links: [down] },
      plain: "peers ! activation pending",
      styled: "[dim:peers ][warning:! activation pending]",
    })),
    ...["unavailable", "disconnected", "unavailable\u001b[31m", "unexpected"].map((status) => ({
      name: JSON.stringify(status),
      configured: true,
      status: { status, inboxMessages: 2, waiting: true, links: [down] },
      plain: "peers ✕ offline",
      styled: "[dim:peers ][warning:✕ offline]",
    })),
  ])(
    "shows the exact plain and themed footer for $name",
    ({ status, configured, plain, styled }) => {
      expect(footerStatus(status, configured)).toBe(plain);
      expect(footerStatus(status, configured, theme)).toBe(styled);
    },
  );

  test.each([
    { name: "up and blank", links: [up, blank], inboxMessages: 0, expected: "peers ✓" },
    {
      name: "probing",
      links: [up, probing, blank],
      inboxMessages: 0,
      expected: "peers ✓ ! dev-01 down",
    },
    {
      name: "two down and unread",
      links: [up, down, { ...down, machineId: "desk" }],
      inboxMessages: 1,
      expected: "peers ● 1 ! 2 links down",
    },
    {
      name: "hostile machine",
      links: [hostile],
      inboxMessages: 0,
      expected: String.raw`peers ✓ ! box\u001b[31m\u009b\u202e down`,
    },
  ])(
    "shows only unavailable, named links in the footer for $name",
    ({ links, inboxMessages, expected }) => {
      expect(footerStatus({ ...connected, links, inboxMessages }, true)).toBe(expected);
    },
  );

  test("lists links in order with UTC times and inert machine names", () => {
    expect(
      statusSummary(
        { ...connected, links: [up, blank, down, { ...probing, machineId: "desk" }, hostile] },
        "",
      ).rows,
    ).toStrictEqual([
      ["Machine", "this machine"],
      ["Scopes", "none"],
      ["Inbox", "Empty"],
      ["Link to laptop", "Up (since 09:00:00 UTC)"],
      [
        "Link to dev-01",
        "Down — sends to it fail at once; the gateway keeps retrying (since 10:00:00 UTC, next try 10:00:30 UTC)",
      ],
      ["Link to desk", "Reconnecting"],
      [
        String.raw`Link to box\u001b[31m\u009b\u202e`,
        "Down — sends to it fail at once; the gateway keeps retrying",
      ],
    ]);
  });

  const emptyRows = [
    ["Machine", "this machine"],
    ["Scopes", "none"],
    ["Inbox", "Empty"],
  ];
  const collaborate = "Open another Pi session to collaborate.";
  const held =
    "The last turn failed, so waiting messages won't wake the model until a turn completes. If no retry is scheduled, send a prompt.";
  const unset = "not enabled (no user-agent pi-peers.json)";

  test.each<{
    name: string;
    status?: StatusSnapshot;
    diagnostic?: string;
    state: string;
    headline: string;
    rows: Array<Array<string>>;
    menu: string;
    notify: string;
  }>([
    {
      name: "not set up",
      diagnostic: unset,
      state: "off",
      headline: "Peers is not set up",
      rows: [],
      menu: "Choose Setup to connect this session to others.",
      notify: "Run /peers setup to connect this session to others.",
    },
    {
      name: "participation disabled",
      diagnostic: "participation disabled",
      state: "off",
      headline: "Peers is turned off",
      rows: [],
      menu: "Choose Setup to turn it back on.",
      notify: "Run /peers setup to turn it back on.",
    },
    {
      name: "snapshot disabled",
      status: { ...connected, enabled: false },
      state: "off",
      headline: "Peers is turned off",
      rows: [],
      menu: "Choose Setup to turn it back on.",
      notify: "Run /peers setup to turn it back on.",
    },
    {
      name: "enabled without runtime",
      diagnostic: "enabled",
      state: "unavailable",
      headline: "Peers is unavailable in this session",
      rows: [],
      menu: "Run /peers reconnect. If that fails, run /peers doctor.",
      notify: "Run /peers reconnect. If that fails, run /peers doctor.",
    },
    {
      name: "start failure",
      diagnostic: "configuration failed",
      state: "failed",
      headline: "Peers could not start in this session",
      rows: [],
      menu: "Run /peers doctor to see what to fix, then /peers reconnect.",
      notify: "Run /peers doctor to see what to fix, then /peers reconnect.",
    },
    {
      name: "disconnected",
      status: { status: "disconnected" },
      state: "unavailable",
      headline: "Peers is unavailable right now",
      rows: emptyRows,
      menu: "Run /peers reconnect. If it keeps failing, run /peers doctor.",
      notify: "Run /peers reconnect. If it keeps failing, run /peers doctor.",
    },
    {
      name: "connected with one scope and two messages",
      status: {
        ...connected,
        peer: peer({ machineId: "dev-01" }),
        scopes: ["local"],
        inboxMessages: 2,
      },
      state: "connected",
      headline: "Connected as dev-01 · scope local",
      rows: [
        ["Machine", "dev-01"],
        ["Scopes", "local"],
        ["Inbox", "2 messages waiting"],
      ],
      menu: collaborate,
      notify: collaborate,
    },
  ])(
    "shows human status rows and next steps for $name",
    ({ status, diagnostic = "", state, headline, rows, menu, notify }) => {
      expect(statusSummary(status, diagnostic, { inMenu: true })).toMatchObject({
        state,
        headline,
        rows,
        next: menu,
      });
      expect(statusSummary(status, diagnostic)).toMatchObject({
        state,
        headline,
        rows,
        next: notify,
      });
    },
  );

  test.each([
    {
      name: "one message held",
      inboxMessages: 1,
      heldForRetry: true,
      inbox: "1 message waiting",
      expected: held,
    },
    {
      name: "one message not held",
      inboxMessages: 1,
      heldForRetry: false,
      inbox: "1 message waiting",
      expected: collaborate,
    },
    {
      name: "no messages held",
      inboxMessages: 0,
      heldForRetry: true,
      inbox: "Empty",
      expected: collaborate,
    },
  ])(
    "explains failed-turn wake holds only for a waiting message: $name",
    ({ inboxMessages, heldForRetry, inbox, expected }) => {
      expect(statusSummary({ ...connected, inboxMessages, heldForRetry }, "")).toMatchObject({
        state: "connected",
        headline: "Connected as this machine",
        next: expected,
        rows: [
          ["Machine", "this machine"],
          ["Scopes", "none"],
          ["Inbox", inbox],
        ],
      });
    },
  );

  test.each([
    {
      code: "activation_pending",
      headline: "Settings saved · waiting for the gateway to restart",
      menu: "Choose Setup and then Activate saved configuration.",
      notify: "Run /peers setup and then Activate saved configuration.",
    },
    {
      code: "activation_unconfirmed",
      headline: "Settings saved · not yet confirmed by the gateway",
      menu: "Run /peers reconnect. If it still waits, choose Setup to activate.",
      notify: "Run /peers reconnect. If it still waits, run /peers setup to activate.",
    },
  ])(
    "distinguishes $code without promising a restart or resend",
    ({ code, headline, menu, notify }) => {
      const status = { status: code };
      expect(statusSummary(status, "", { inMenu: true })).toStrictEqual({
        state: "pending",
        headline,
        rows: emptyRows,
        next: menu,
        technical: [
          `Runtime status: ${code}`,
          "Exact runtime: machine= session= nonce=",
          "Inbox: 0 messages / 0 bytes · receipts=0 · operations=0 · relations=0",
          "Wake notice: none · inbox admission does not imply reading or work completion.",
          "Saved but not active yet. Passive reconnect never restarts a gateway; nothing is resent.",
          "/peers setup, then Activate saved configuration, can restart once, only if the running and saved machine names match.",
          "Existing sessions may still use old trust.",
        ],
      });
      expect(statusSummary(status, "").next).toBe(notify);
    },
  );

  test("status bounds scopes and keeps complete graphemes in a long machine name", () => {
    const cluster = "👩🏽‍💻";
    const shown = `${cluster.repeat(63)}…`;
    const report = statusSummary(
      {
        ...connected,
        peer: peer({ machineId: cluster.repeat(65) }),
        scopes: ["one", " ", "two  \t three", "four", "not shown"],
      },
      "",
    );
    expect(report.headline).toBe(`Connected as ${shown} · scopes one, two three, four`);
    expect(report.rows).toContainEqual(["Machine", shown]);
    expect(report.rows).toContainEqual(["Scopes", "one, two three, four"]);
    const exact = cluster.repeat(64);
    expect(
      statusSummary({ ...connected, peer: peer({ machineId: exact }) }, "").rows,
    ).toContainEqual(["Machine", exact]);
  });

  test("fallback diagnostics do not claim a connection or a timestamp", () => {
    expect(statusSummary(undefined, "   ").technical).toContain("Diagnostic: none");
    const missing = statusSummary({ links: [{ ...down, since: -1, nextProbe: 0 }] }, "");
    expect(missing.technical).toContain("Runtime status: unknown");
    expect(missing.rows.at(-1)?.[1]).toMatch(/^Down[^()]+$/u);
  });

  test("places runtime identity and accounting in technical details after next steps", () => {
    const snapshot = {
      ...connected,
      peer: peer({ sessionId: "019a1234-5678-7abc-8def-0123456789ab" }),
      scopes: ["team"],
      inboxMessages: 2,
      inboxBytes: 128,
      receipts: 3,
      operations: 1,
      relations: 1,
      notice: "degraded_unobserved",
      messages: ["secret message body"],
      publications: ["secret publication"],
    };
    expect(statusText(statusSummary(snapshot, ""))).toBe(
      [
        "Connected as alpha · scope team",
        "Machine: alpha",
        "Scopes: team",
        "Inbox: 2 messages waiting",
        "Next: Open another Pi session to collaborate.",
        "Technical details:",
        "  Runtime status: connected",
        `  Exact runtime: machine=alpha session=019a1234-5678-7abc-8def-0123456789ab nonce=${"a".repeat(32)}`,
        "  Inbox: 2 messages / 128 bytes · receipts=3 · operations=1 · relations=1",
        "  Wake notice: degraded_unobserved · inbox admission does not imply reading or work completion.",
      ].join("\n"),
    );
    expect(statusText({ state: "off", headline: "Off", rows: [], technical: [] })).toBe("Off");
  });

  test.each([
    {
      name: "generic activation failure",
      error: new Error("busy"),
      technical: ["detail"],
      lines: [
        "Next: Choose Reconnect. If that fails, choose Setup › Activate saved configuration.",
        "Technical details:",
        "  busy",
        "  detail",
      ],
    },
    {
      name: "explicit inactivity",
      error: new NotActiveError("Pi is busy. Try again when idle."),
      technical: [],
      lines: ["Next: Pi is busy. Try again when idle."],
    },
  ])("reports saved settings with a plain next step for $name", ({ error, technical, lines }) => {
    expect(outcomeLines(afterSave(error, technical))).toStrictEqual([
      "! Settings saved but not active yet",
      ...lines,
    ]);
  });
});
