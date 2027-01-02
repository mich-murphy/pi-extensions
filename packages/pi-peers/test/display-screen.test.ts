import { describe, expect, test } from "vitest";
import { readPeers } from "./bombadil/peers-screen.ts";

const border = "─".repeat(80);
const selectHint = " ↑↓ navigate  enter select  escape/ctrl+c cancel";
const inputHint = " enter submit  escape/ctrl+c cancel";

function dialog(
  title: string,
  body: ReadonlyArray<string>,
  controls: ReadonlyArray<string>,
  hint = selectHint,
) {
  return [border, "", ` ${title}`, ...body, "", ...controls, "", hint, "", border];
}

const result = (headline: string, ...lines: Array<string>) =>
  readPeers(dialog("Result", [headline, ...lines], [" → Close"]));

describe("Bombadil screen facts", () => {
  test("reads the root selector inside Pi chrome without counting transcript arrows", () => {
    const probe = "probe:ok peers ⋯ setting up";
    const screen = readPeers([
      selectHint,
      " → chat text with a cursor",
      ...dialog("Peers", [], [" → Status: Not set up", "   Setup: Set up", "   Doctor"]),
      ">",
      probe,
    ]);
    expect(screen.dialog).toStrictEqual({
      title: "Peers",
      lines: [],
      page: 1,
      pages: 1,
      options: ["Status: Not set up", "Setup: Set up", "Doctor"],
      selected: "Status: Not set up",
      highlights: 1,
      input: false,
      inputText: null,
    });
    expect(screen).toMatchObject({
      result: false,
      headline: null,
      outcome: null,
      statusOff: false,
      footer: "peers ⋯ setting up",
      probe,
      consent: null,
      reports: 0,
      working: false,
      commandDraft: null,
    });
  });

  test.each([
    ["Mode: Local only", "Setup"],
    ["Discover: On", "Permissions"],
  ])("reads the selected option %s only from the dialog controls", (selected, title) => {
    expect(
      readPeers(dialog(title, [" → misleading title"], [` → ${selected}`])).dialog,
    ).toMatchObject({
      title,
      lines: ["→ misleading title"],
      selected,
      options: [selected],
      highlights: 1,
      input: false,
      inputText: null,
    });
  });

  test.each([
    ["editor", ["> alpha"], "alpha"],
    ["empty editor", [">"], ""],
    ["editor with no input row", [], ""],
  ] as const)("reads the %s using only its own body", (_name, rows, inputText) => {
    const title = "Label: alpha (blank keeps current)";
    const screen = readPeers(["> other Pi text", ...dialog(title, [], rows, inputHint)]);
    expect(screen.dialog).toMatchObject({
      title,
      input: true,
      inputText,
      selected: null,
      highlights: 0,
      options: [],
    });
  });

  test.each([
    ["peers ⋯ checking setup", true, false],
    ["peers ⋯ setting up", false, false],
    ["peers ⋯ Download gateway", false, true],
  ])("does not mistake progress %s for an outcome", (footer, loading, working) => {
    expect(readPeers(["✓ Check plan", `probe:ok ${footer}`])).toMatchObject({
      loading,
      working,
      result: false,
      headline: null,
      outcome: null,
    });
  });

  test.each([
    ["✓ Peers set up — connected as alpha", "ok"],
    ["✗ Setup failed: unexpected error", "fail"],
  ])("reads the result screen headed %s", (headline, outcome) => {
    expect(result(headline, "Machine: alpha")).toMatchObject({
      dialog: { title: "Result", lines: [headline, "Machine: alpha"], selected: "Close" },
      result: true,
      headline,
      outcome,
    });
  });

  test.each([
    ["ordinary chrome", "Notes · Esc back extra"],
    ["unrelated hint", "Notes · Esc back"],
    ["a missing bottom border", selectHint],
  ])("does not promote unrelated rows with %s", (_name, hint) => {
    expect(readPeers([" → unrelated", "probe:ok", "> prompt", hint]).dialog).toBeNull();
  });

  test("does not infer a title from a clipped selector", () => {
    expect(readPeers([" → Setup", "", selectHint, "", border]).dialog).toMatchObject({
      title: null,
      selected: "Setup",
      highlights: 1,
    });
  });

  test.each([
    ["editor instead of a border", [">"], false],
    ["border on a later row", [">", border], false],
    ["partial rule", ["────x"], false],
    ["full rule immediately below the spacer", [border], true],
  ] as const)("checks the bottom edge with %s", (_name, rows, shown) => {
    const view = dialog("Peers", [], [" → Status"]);
    expect(readPeers([...view.slice(0, -1), ...rows]).dialog !== null).toBe(shown);
  });

  test("a rule on row zero cannot be the bottom border without a hint", () => {
    expect(readPeers([border]).dialog).toBeNull();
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
    ["✓ Gateway updated to 1.2.3", "ok"],
    ["! Gateway update saved", "pending"],
    ["✓ Gateway 1.2.3 installed", "ok"],
    ["✗ Update failed: unexpected error", "fail"],
    ["! Settings saved — not active yet", null],
    ["✗ Setup failed — unexpected error", null],
    ["✓ Config file: ok", null],
    ["Machine: alpha", null],
  ])("classifies headline %s as %s", (headline, outcome) => {
    expect(result(headline).outcome).toBe(outcome);
  });

  test.each([
    [
      "next before facts",
      ["Next: Other sessions stay connected.", "Saved copy: /x/pi-peers.json.disabled-1"],
      true,
    ],
    ["fact before next", ["Machine: alpha", "Next: Choose Reconnect."], false],
    ["no next step", [], true],
  ] as const)("reads outcome ordering with %s", (_name, lines, nextFollows) => {
    expect(result("✓ Peers turned off", ...lines)).toMatchObject({
      headline: "✓ Peers turned off",
      outcome: "ok",
      nextFollows,
    });
  });

  test("does not take a later page's first line for the result headline", () => {
    expect(
      readPeers(dialog("Result (3/9)", ["✓ Peers turned off"], [" → Back", "   Next page"])),
    ).toMatchObject({
      dialog: { title: "Result", page: 3, pages: 9 },
      result: true,
      headline: null,
      outcome: null,
    });
  });

  test("reads only list rows and takes consent counters from the probe", () => {
    const probe = "probe:ok consent:Disable#3 reports:2";
    expect(
      readPeers([
        "reports:9 consent:Apply#88",
        ...dialog(
          "Setup",
          ["Nothing changes until you choose Apply."],
          ["   Mode: Local only", "   Review details", " → Apply: No changes", "(3/5)"],
        ),
        probe,
      ]),
    ).toMatchObject({
      dialog: {
        selected: "Apply: No changes",
        options: ["Mode: Local only", "Review details", "Apply: No changes"],
      },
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
    expect(readPeers([...dialog("Status", [status], [" → Back"]), "probe:ok"])).toMatchObject({
      dialog: { title: "Status" },
      statusOff,
      probe: "probe:ok",
      consent: null,
      reports: 0,
    });
  });
});
