import { describe, expect, test } from "vitest";
import { bottomBorderBelow, readMenu } from "../../../test-support/bombadil-menu.ts";
import { outcomeOf, readPeers } from "./bombadil/peers-screen.ts";

const border = "─".repeat(80);
const rootHint = "Enter select · Esc close";
const reportHint = "Enter close · Esc back";

describe("Bombadil screen facts", () => {
  test("reads the root menu inside Pi chrome without counting transcript arrows", () => {
    const body = [
      "",
      "→ Status     Not set up",
      "Setup      Set up",
      "Doctor",
      "",
      "Show whether peers is connected → details",
    ];
    expect(
      readPeers(
        [
          "→ chat text with a cursor",
          "Peers",
          ...body,
          rootHint,
          border,
          ">",
          "probe:ok peers ⋯ setting up",
        ],
        20,
      ),
    ).toStrictEqual({
      body,
      title: "Peers",
      path: ["Peers"],
      depth: 0,
      hint: rootHint,
      hintGroups: { keys: "Enter select", esc: "close" },
      cursors: 1,
      selected: "Status",
      titleShown: true,
      hintShown: true,
      bottomShown: true,
      kind: "root",
      esc: "close",
      rows: [
        { label: "Status", value: "Not set up" },
        { label: "Setup", value: "Set up" },
        { label: "Doctor", value: "" },
      ],
      scrollTop: 1,
      headline: null,
      outcome: null,
      nextFollows: null,
      editorText: null,
      steps: { done: 0, running: 0, pending: 0 },
      reported: [],
      statusOff: true,
      footer: "peers ⋯ setting up",
      probe: "probe:ok peers ⋯ setting up",
      consent: null,
      reports: null,
      height: 20,
    });
  });

  test.each([
    {
      view: "list",
      kind: "list",
      path: ["Peers", "Setup"],
      row: "→ Mode  Local only",
      hint: "Enter select · Esc back",
      selected: "Mode",
      cursors: 1,
      editorText: null,
    },
    {
      view: "editor",
      kind: "editor",
      path: ["Peers", "Setup", "Label"],
      row: "> alpha",
      hint: "Enter save · Esc back",
      selected: null,
      cursors: 0,
      editorText: "alpha",
    },
    {
      view: "empty editor",
      path: ["Peers", "Setup", "Label"],
      row: ">",
      hint: "Enter save · Esc back",
      selected: null,
      cursors: 0,
      editorText: "",
      kind: "editor",
    },
    {
      view: "editor with no input row",
      path: ["Peers", "Setup", "Label"],
      row: "Enter a label",
      hint: "Enter save · Esc back",
      selected: null,
      cursors: 0,
      editorText: null,
      kind: "editor",
    },
    {
      view: "toggle",
      kind: "toggle",
      path: ["Peers", "Setup", "Permissions"],
      row: "→ read  On",
      hint: "Enter toggle · Esc back",
      selected: "read",
      cursors: 1,
      editorText: null,
    },
  ])(
    "reads the $view using only its own body",
    ({ kind, path, row, hint, selected, cursors, editorText }) => {
      expect(
        readPeers(["> other Pi text", path.join(" › "), row, hint, border, ">"], 20),
      ).toMatchObject({
        kind,
        path,
        depth: path.length - 1,
        esc: "back",
        selected,
        cursors,
        editorText,
        body: [row],
      });
    },
  );

  test("counts progress steps without treating their glyphs as an outcome", () => {
    expect(
      readPeers(
        [
          "Peers › Setup › Applying",
          "✓ Check plan",
          "… Download gateway (2s)",
          "· Start gateway",
          "Working… · Esc hide",
          border,
        ],
        20,
      ),
    ).toMatchObject({
      kind: "progress",
      esc: "hide",
      depth: 2,
      cursors: 0,
      headline: null,
      outcome: null,
      reported: [],
      steps: { done: 1, running: 1, pending: 1 },
    });
  });

  test.each([
    { headline: "✓ Peers set up — connected as alpha", outcome: "ok" },
    { headline: "✗ Setup failed: unexpected error", outcome: "fail" },
  ])("reads the result screen headed $headline", ({ headline, outcome }) => {
    expect(
      readPeers(["Peers › Setup › Result", headline, "Machine  alpha", reportHint, border], 20),
    ).toMatchObject({
      kind: "outcome",
      esc: "back",
      depth: 2,
      headline,
      outcome,
      reported: [headline],
      steps: { done: 0, running: 0, pending: 0 },
      nextFollows: null,
    });
  });

  test("uses the first hint after the title and counts only body cursors", () => {
    const hint = "Enter x · Esc back";
    expect(
      readMenu([hint, "→ chat text with a cursor", "Title", "→ a  1", hint, border, hint], {
        title: /^Title$/u,
        hint: /^Enter x · Esc (?<esc>back)$/u,
        separator: " › ",
      }),
    ).toStrictEqual({
      title: "Title",
      path: ["Title"],
      depth: 0,
      hint,
      hintGroups: { esc: "back" },
      body: ["→ a  1"],
      cursors: 1,
      selected: "a",
      titleShown: true,
      hintShown: true,
      bottomShown: true,
    });
  });

  test.each([
    { name: "ordinary chrome", row: "Notes · Esc back extra", hintShown: false, kind: null },
    { name: "a clipped title", row: rootHint, hintShown: true, kind: "root" },
    { name: "an unrelated hint", row: "Notes · Esc back", hintShown: true, kind: null },
  ])(
    "does not promote unrelated rows when the title is missing in $name",
    ({ row, hintShown, kind }) => {
      expect(readPeers(["→ unrelated", "probe:ok", "> prompt", row], 20)).toMatchObject({
        title: null,
        path: null,
        depth: -1,
        kind,
        titleShown: false,
        hintShown,
        body: [],
        cursors: 0,
        selected: null,
      });
    },
  );

  test.each([
    {
      name: "editor instead of a border",
      rows: ["Peers", "→ Status", rootHint, ">"],
      shown: false,
    },
    {
      name: "border on a later row",
      rows: ["Peers", "→ Status", rootHint, ">", border],
      shown: false,
    },
    { name: "partial rule", rows: ["Peers", "→ Status", rootHint, "────x"], shown: false },
    {
      name: "full rule immediately below",
      rows: ["Peers", "→ Status", rootHint, border],
      shown: true,
    },
  ])("checks the bottom edge with $name", ({ rows, shown }) => {
    expect(readPeers(rows, rows.length).bottomShown).toBe(shown);
  });

  test("a rule on row zero cannot be the bottom border without a hint", () => {
    expect(bottomBorderBelow([border], -1)).toBe(false);
  });

  test.each([
    ["✓ Peers set up — connected as alpha", "ok"],
    ["✓ Settings changed — connected as alpha", "ok"],
    ["✓ Peers turned off", "ok"],
    ["✓ Reconnected — Connected as alpha", "ok"],
    ["! Settings saved but not active yet", "pending"],
    ["✗ Reconnect failed: peers is unavailable right now", "fail"],
    ["✗ Changing settings failed: the gateway started or stopped since you reviewed", "fail"],
    ["✗ Setup failed: no verified gateway download for this platform", "fail"],
    ["✗ Reset failed: pi-peers.json was edited by hand", "fail"],
    ["✗ Failed: unexpected error", "fail"],
    ["✓ Gateway 1.2.3 installed", "ok"],
    ["✓ Connected with the saved settings", "ok"],
    ["✓ Linked over Tailscale — 100.64.0.1:4747", "ok"],
    ["! Gateway update saved", "pending"],
    ["✗ Update failed: unexpected error", "fail"],
    ["! Settings saved — not active yet", null],
    ["✗ Setup failed — unexpected error", null],
    ["✓ Config file: ok", null],
    ["✓ Gateway: Socket found. Run /peers status to see the live connection.", null],
    ["Machine: alpha", null],
  ])("classifies headline %s as %s", (headline, outcome) => {
    expect(outcomeOf(headline)).toBe(outcome);
  });

  test.each([
    {
      name: "next before facts",
      body: [
        "",
        "✓ Peers turned off",
        "",
        "Next: Other open Pi sessions stay connected until they close.",
        "",
        "Saved copy: /x/pi-peers.json.disabled-1",
      ],
      headline: "✓ Peers turned off",
      outcome: "ok",
      nextFollows: true,
      scrollTop: 1,
    },
    {
      name: "fact before next",
      body: ["! Settings saved but not active yet", "Machine: alpha", "Next: Choose Reconnect."],
      headline: "! Settings saved but not active yet",
      outcome: "pending",
      nextFollows: false,
      scrollTop: 1,
    },
    {
      name: "no next step",
      body: ["✓ Peers turned off"],
      headline: "✓ Peers turned off",
      outcome: "ok",
      nextFollows: null,
      scrollTop: 1,
    },
    {
      name: "scrolled past headline",
      body: ["Gateway: x", "(3–4 of 9)"],
      headline: null,
      outcome: null,
      nextFollows: null,
      scrollTop: 3,
    },
  ])(
    "reads outcome ordering and scroll position with $name",
    ({ body, headline, outcome, nextFollows, scrollTop }) => {
      expect(readPeers(["Peers › Result", ...body, reportHint, border], 20)).toMatchObject({
        kind: "outcome",
        headline,
        outcome,
        nextFollows,
        scrollTop,
      });
    },
  );

  test("reads only list rows and takes consent counters from the probe", () => {
    const probe = "probe:ok consent:Disable#3 reports:2";
    expect(
      readPeers(
        [
          "reports:9 consent:Apply#88",
          "Peers › Setup",
          "Nothing changes until you choose Apply.",
          "",
          "Mode            Local only",
          "Review details",
          "→ Apply         No changes",
          "(3/5)",
          "",
          "Change a setting above first.",
          "Enter select · Esc back",
          border,
          probe,
        ],
        20,
      ),
    ).toMatchObject({
      selected: "Apply",
      rows: [
        { label: "Mode", value: "Local only" },
        { label: "Review details", value: "" },
        { label: "Apply", value: "No changes" },
      ],
      probe,
      reports: 2,
      consent: { action: "Disable", count: 3 },
      statusOff: false,
    });
  });

  test.each([
    ["Peers is turned off", true],
    ["Peers is not set up", true],
    ["Connected as alpha", false],
  ])("reads status with %s and no probe counters", (status, statusOff) => {
    expect(
      readPeers(["Peers › Status", status, "Enter scroll · Esc back", border, "probe:ok"], 20),
    ).toMatchObject({ kind: "report", statusOff, probe: "probe:ok", consent: null, reports: null });
  });
});
