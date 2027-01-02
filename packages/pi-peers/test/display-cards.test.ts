import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Schema } from "effect";
import { describe, expect, test } from "vitest";
import { toolPresentation } from "../adapter/presentation.js";
import type { RenderPayload } from "../adapter/presentation.js";
import { registerTools } from "../adapter/tools.js";
import { testClock } from "./support/clock.js";
import { hexId, remotePeer, result } from "./support/frames.js";
import { toolRecorder } from "./support/host.js";
import { toolSession } from "./support/tool-session.js";

function isPeersCallRenderer(
  renderer: unknown,
): renderer is ReturnType<typeof toolPresentation>["renderCall"] {
  return typeof renderer === "function";
}

function displayed(line: string): string {
  return line.replaceAll("\u001b[0m", "").trimEnd();
}

const plain = { fg: (_tone: string, text: string) => text };
const styled = {
  fg: (tone: string, text: string) => `[${tone}:${text}]`,
  bold: (text: string) => `{${text}}`,
};
const keyHint = (_id: string, hint: string) => `ctrl+o ${hint}`;
const admitted = { to: "s-4f2a", id: "m-3f2a", outcome: { tag: "admitted" } };
const forbidden = { tag: "not_admitted", code: "forbidden" };
const unknown = { tag: "unknown", code: "unavailable" };
const uncertain =
  "UNKNOWN — Delivery uncertain; may already be in peer inbox. Do not resend as new.";

function call(name: string, args: Schema.Json | undefined, theme = plain, expanded = false) {
  return toolPresentation(name)
    .renderCall(args, theme, { args, keyHint, expanded, isError: false })
    .render(160)
    .map((line) => displayed(line));
}

function card(
  name: string,
  payload: RenderPayload | undefined,
  {
    args,
    expanded = false,
    isPartial = false,
    isError = false,
    width = 160,
    theme = plain,
    labelForHandle,
  }: {
    args?: Schema.Json;
    expanded?: boolean;
    isPartial?: boolean;
    isError?: boolean;
    width?: number;
    theme?: typeof plain;
    labelForHandle?: (handle: string) => string | undefined;
  } = {},
) {
  return toolPresentation(name, labelForHandle)
    .renderResult(payload, { expanded, isPartial }, theme, { args, expanded, isError, keyHint })
    .render(width)
    .map((line) => displayed(line));
}

const fallback = (count: number) => ({
  content: Array.from({ length: count }, (_, i) => ({
    type: "text" as const,
    text: `line ${i + 1}`,
  })),
});

function value(entry: Schema.Json): RenderPayload {
  return { details: { value: entry } };
}

function undefinedField<T extends object>(entry: T, field: string): T {
  return Object.defineProperty(entry, field, { enumerable: true, value: undefined });
}

const listPresence = "presence only · labels are self-reported";
const firstPeers = [
  {
    handle: "s-4f2a",
    label: "alpha/admin (you)",
    sessionId: "hidden-session",
    runtimeNonce: "hidden-nonce",
  },
  { handle: "s-2", label: "api", machine: "dev-01" },
  { handle: "s-1", self: true, restarted: true, machine: "laptop" },
];
const firstPeerRows = [
  "  alpha/admin (you) · s-4f2a",
  "  api · s-2 · dev-01",
  "  s-1 (you) (restarted) · laptop",
];
const fourth = { handle: "s-4", machine: "desk", linkDown: true };
const fourthRow = "  s-4 (link down) · desk";
const otherPeers = Array.from({ length: 60 }, (_, i) => ({ handle: `s-extra-${i + 1}` }));
const otherPeerRows = Array.from({ length: 60 }, (_, i) => `  s-extra-${i + 1}`);

const taken = {
  from: "s-91c0",
  kind: "request",
  content: "Line one\nLine two\nLine three",
  id: "m-9c01",
  replyTo: "m-3f2a",
  scopeId: "team",
  sender: { machineId: "alpha", sessionId: "hidden-session", runtimeNonce: "hidden-nonce" },
};
const single = { from: "s-91c0", kind: "request", content: "Quick note" };
const singleRows = ["← s-91c0 · request", "  Quick note"];
const sendBody = { to: "s-4f2a", kind: "request", content: "First line\nSecond line" };

describe("Peers tool cards", () => {
  test.each([
    {
      name: "listing by scope",
      tool: "peers_list",
      args: { scope: "team" },
      expected: "peers_list scope team",
    },
    {
      name: "send with an enumerable undefined body",
      tool: "peers_send",
      args: undefinedField({ to: "s-4f2a", kind: "request" }, "content"),
      expected: "peers_send → s-4f2a · request",
    },
    {
      name: "incomplete take arguments",
      tool: "peers_take",
      args: undefined,
      expected: "peers_take up to 4 messages",
    },
    {
      name: "take arguments without a wait",
      tool: "peers_take",
      args: { limit: 7 },
      expected: "peers_take up to 7 messages",
    },
    {
      name: "zero wait",
      tool: "peers_take",
      args: { waitSeconds: 0 },
      expected: "peers_take up to 4 messages",
    },
    {
      name: "positive wait",
      tool: "peers_take",
      args: { waitSeconds: 60 },
      expected: "peers_take waiting up to 60s · limit 4",
    },
    {
      name: "clear screen",
      tool: "peers_take",
      args: { limit: "\u001b[2J" },
      expected: String.raw`peers_take up to \u001b[2J messages`,
    },
    {
      name: "clipboard OSC",
      tool: "peers_take",
      args: { limit: "\u001b]52;c;x\u0007" },
      expected: String.raw`peers_take up to \u001b]52;c;x\u0007 messages`,
    },
    {
      name: "C1 control",
      tool: "peers_take",
      args: { limit: "\u0080" },
      expected: String.raw`peers_take up to \u0080 messages`,
    },
    {
      name: "C1 style",
      tool: "peers_take",
      args: { limit: "5\u009b31m" },
      expected: String.raw`peers_take up to 5\u009b31m messages`,
    },
    {
      name: "embedded clear screen",
      tool: "peers_take",
      args: { limit: "a\u001b[2Jb" },
      expected: String.raw`peers_take up to a\u001b[2Jb messages`,
    },
    {
      name: "multiline value",
      tool: "peers_take",
      args: { limit: "a\nb" },
      expected: "peers_take up to a b messages",
    },
    {
      name: "send with a qualified handle",
      tool: "peers_send",
      args: { to: "s-4f2a/2", kind: "request" },
      expected: "peers_send → s-4f2a/2 · request",
    },
  ])("shows the full call line for $name", ({ tool, args, expected }) => {
    expect(call(tool, args)).toStrictEqual([expected]);
    expect(call(tool, args, plain, true)).toStrictEqual([expected]);
  });

  test.each([
    ["peers_list", {}, "peers_list"],
    ["peers_send", { to: "s-4f2a" }, "peers_send → s-4f2a"],
    ["peers_send", { to: [] }, "peers_send → …"],
    ["peers_take", { waitSeconds: "2" }, "peers_take waiting up to 2s · limit 4"],
    ["peers_take", { waitSeconds: "0" }, "peers_take up to 4 messages"],
    ["peers_take", { waitSeconds: "later" }, "peers_take up to 4 messages"],
    ["peers_take", { waitSeconds: -1 }, "peers_take up to 4 messages"],
    ["peers_take", { waitSeconds: [2] }, "peers_take up to 4 messages"],
    ["peers_take", { limit: "a  \t\n b" }, "peers_take up to a b messages"],
  ] as const)("formats %s with arguments %j", (tool, args, expected) => {
    expect(call(tool, structuredClone(args))).toStrictEqual([expected]);
  });

  test("shows only the title for an unknown tool call", () => {
    expect(call("other", {})).toStrictEqual(["other"]);
  });

  test("styles the send title when bold is available", () => {
    expect(call("peers_send", { to: "s-4f2a/2", kind: "request" }, styled)).toStrictEqual([
      "[toolTitle:{peers_send}] [muted:→] [accent:s-4f2a/2] [muted:· request]",
    ]);
  });

  test.each([
    {
      name: "absent payload",
      tool: "peers_send",
      payload: undefined,
      expected: ["Result unavailable"],
    },
    {
      name: "malformed discovery",
      tool: "peers_list",
      payload: value({ peers: {} }),
      expected: ["Discovery result unavailable"],
    },
    {
      name: "malformed inbox",
      tool: "peers_take",
      payload: value({ messages: "bad" }),
      expected: ["Inbox result unavailable"],
    },
    {
      name: "malformed outcome",
      tool: "peers_send",
      payload: value({ outcome: { tag: "bad" } }),
      expected: ["Outcome unavailable · bad"],
    },
    {
      name: "admission with undefined note",
      tool: "peers_send",
      payload: value(undefinedField({ outcome: { tag: "admitted" } }, "note")),
      expected: ["Added to peer inbox"],
    },
    {
      name: "structured refusal",
      tool: "peers_take",
      payload: value({ tag: "error", code: "forbidden", resource: "operations" }),
      expected: ["Failed · forbidden · operations"],
    },
    {
      name: "unknown tool",
      tool: "other",
      payload: value(admitted),
      expected: ["Result unavailable"],
    },
  ])("shows the full result for $name", ({ tool, payload, expected }) => {
    expect(card(tool, payload)).toStrictEqual(expected);
    expect(card(tool, payload, { expanded: true })).toStrictEqual(expected);
  });

  test("omits missing refusal resources and does not render image attachments as text", () => {
    expect(card("peers_take", value({ tag: "error", code: "forbidden" }))).toStrictEqual([
      "Failed · forbidden",
    ]);
    expect(
      card("peers_take", { content: [{ type: "image", data: "", mimeType: "image/png" }] }),
    ).toStrictEqual(["Result unavailable"]);
  });

  test("expanded replay shows a placeholder, not forged sender metadata, for an incomplete entry", () => {
    const payload = value({ messages: [{ kind: "request", fromLabel: 27, content: {} }] });
    expect(card("peers_take", payload, { expanded: true, theme: styled })).toStrictEqual([
      "[muted:1 message]",
      "[muted:←] [accent:…] [muted:· request]",
      "  [toolOutput:…]",
    ]);
    expect(card("peers_take", payload).slice(-1)).toStrictEqual(["  …"]);
  });

  test("take replay retains indentation on expansion but reports just one hidden line in preview", () => {
    const payload = value({ messages: [{ ...single, content: "   first\na\tb" }] });
    expect(card("peers_take", payload).slice(-2)).toStrictEqual([
      "  first",
      "  ... (1 more line, ctrl+o to expand)",
    ]);
    expect(card("peers_take", payload, { expanded: true })).toContain("  a  b");
    const trailing = value({ messages: [{ ...single, content: `${"x".repeat(84)}   ` }] });
    expect(card("peers_take", trailing).at(-1)).toBe(`  ${"x".repeat(84)}`);
  });

  test.each([0, ""])("send replay does not invent a body from %j", (content) => {
    const payload = value({ outcome: admitted.outcome });
    expect(card("peers_send", payload, { args: { content }, expanded: true })).toStrictEqual([
      "Added to peer inbox",
    ]);
    expect(card("peers_send", payload, { args: { content } })).toStrictEqual([
      "Added to peer inbox",
    ]);
  });

  test("compact wrapping keeps the no-resend warning after a long body preview", () => {
    const args = { content: "x".repeat(84) };
    const warning = card("peers_send", value({ outcome: unknown }), { args, width: 1 });
    expect(warning.join("").replaceAll(" ", "")).toContain("Donotresendasnew.");
    for (const outcome of [admitted.outcome, forbidden, { tag: "bad" }]) {
      const compact = card("peers_send", value({ outcome }), { args, width: 1 });
      expect(compact.join("")).not.toContain(args.content);
    }
  });

  test("distinguishes an in-progress result from failure and preserves text fallback", () => {
    expect(card("peers_send", value(admitted), { isPartial: true })).toStrictEqual([
      "In progress · outcome not final",
    ]);
    expect(
      card(
        "peers_send",
        { content: [{ type: "text", text: "Connection failed" }] },
        { expanded: true, isError: true },
      ),
    ).toStrictEqual(["Failed · tool execution error", "Result unavailable", "Connection failed"]);
  });

  test("escapes hostile fallback result text in both tool output and error tones", () => {
    const content = [
      { type: "text", text: "Failure \u001b]52;c;unsafe\u0007 \u009b31m A\u0000B \u202eRTL" },
    ] as const;
    const outputText = String.raw`Failure \u001b]52;c;unsafe\u0007 \u009b31m A\u0000B \u202eRTL`;
    expect(card("peers_send", { content: [...content] }, { theme: styled })).toStrictEqual([
      "[toolOutput:Result unavailable]",
      `[toolOutput:${outputText}]`,
    ]);
    expect(
      card(
        "peers_send",
        { details: {}, content: [...content] },
        { theme: styled, expanded: true, isError: true },
      ),
    ).toStrictEqual([
      "[error:Failed · tool execution error]",
      "[error:Result unavailable]",
      `[error:${outputText}]`,
    ]);
  });

  test.each([
    { count: "0 peers", peers: [], compact: [], expanded: [] },
    {
      count: "1 peer",
      peers: firstPeers.slice(0, 1),
      compact: ["  alpha/admin (you) · s-4f2a"],
      expanded: ["  alpha/admin (you) · s-4f2a"],
    },
    { count: "3 peers", peers: firstPeers, compact: firstPeerRows, expanded: firstPeerRows },
    {
      count: "4 peers",
      peers: [...firstPeers, fourth],
      compact: [...firstPeerRows, "  ... (1 more, ctrl+o to expand)"],
      expanded: [...firstPeerRows, fourthRow],
    },
    {
      count: "64 peers",
      peers: [...firstPeers, fourth, ...otherPeers],
      compact: [...firstPeerRows, "  ... (61 more, ctrl+o to expand)"],
      expanded: [...firstPeerRows, fourthRow, ...otherPeerRows],
    },
  ])(
    "shows $count with the listing row limit only in the compact card",
    ({ count, peers, compact, expanded }) => {
      const payload = value({ tag: "ok", value: { peers } });
      const before = structuredClone(payload);
      const header = `${count} · ${listPresence}`;
      expect(card("peers_list", payload)).toStrictEqual([header, ...compact]);
      expect(card("peers_list", payload, { expanded: true })).toStrictEqual([header, ...expanded]);
      expect(payload).toStrictEqual(before);
    },
  );

  test("styles claimed label text differently from actual self and restart marks", () => {
    expect(card("peers_list", value({ peers: firstPeers }), { theme: styled })).toStrictEqual([
      "[muted:3 peers] [dim:· presence only · labels are self-reported]",
      "  [accent:alpha/admin (you)] [dim:· s-4f2a]",
      "  [accent:api] [dim:· s-2 · dev-01]",
      "  [accent:s-1] [success:(you)] [warning:(restarted)] [dim:· laptop]",
    ]);
  });

  test.each([
    { count: "0 messages", messages: [], compact: [], expanded: [] },
    {
      count: "1 message",
      messages: [single],
      compact: singleRows,
      expanded: [...singleRows, "  from s-91c0"],
    },
    {
      count: "3 messages",
      messages: [single, single, single],
      compact: [...singleRows, ...singleRows, ...singleRows],
      expanded: [
        ...singleRows,
        "  from s-91c0",
        ...singleRows,
        "  from s-91c0",
        ...singleRows,
        "  from s-91c0",
      ],
    },
    {
      count: "4 messages",
      messages: [single, single, single, { ...single, content: "Last note" }],
      compact: [
        ...singleRows,
        ...singleRows,
        ...singleRows,
        "  ... (1 more message, ctrl+o to expand)",
      ],
      expanded: [
        ...singleRows,
        "  from s-91c0",
        ...singleRows,
        "  from s-91c0",
        ...singleRows,
        "  from s-91c0",
        "← s-91c0 · request",
        "  Last note",
        "  from s-91c0",
      ],
    },
  ])(
    "shows $count with the message limit only in the compact card",
    ({ count, messages, compact, expanded }) => {
      const payload = value({ tag: "ok", value: { messages } });
      expect(card("peers_take", payload)).toStrictEqual([count, ...compact]);
      expect(card("peers_take", payload, { expanded: true })).toStrictEqual([count, ...expanded]);
    },
  );

  test("takes exactly the compact line budget and explains overflow at the next line", () => {
    const entry = { ...single, content: "a\nb" };
    const payload = value({ messages: [entry, entry, entry, entry, entry] });
    expect(card("peers_take", payload).at(-1)).toBe("  ... (2 more messages, ctrl+o to expand)");
    expect(card("peers_list", fallback(11)).at(-1)).toBe("line 11");
    const compact = card("peers_list", fallback(12));
    expect(compact).toHaveLength(12);
    expect(compact.at(-1)).toMatch(/expand for details/u);
    expect(card("peers_list", fallback(12), { expanded: true }).at(-1)).toBe("line 12");
  });

  test("takes the first nonempty preview and shows bodies and safe metadata on expansion", () => {
    const labeled = value({
      messages: [{ ...taken, fromLabel: "fix-pi-peers", content: "\nLine one\nLine two" }],
    });
    const finished = value({ messages: [{ ...taken, status: "completed" }] });
    const args = { limit: 4, waitSeconds: 60 };
    const before = structuredClone({ labeled, finished, args });
    expect(card("peers_take", labeled, { args })).toStrictEqual([
      "1 message",
      "← fix-pi-peers (s-91c0) · request",
      "  Line one",
      "  ... (2 more lines, ctrl+o to expand)",
    ]);
    expect(card("peers_take", finished, { args, expanded: true })).toStrictEqual([
      "1 message",
      "← s-91c0 · request · completed",
      "  Line one",
      "  Line two",
      "  Line three",
      "  from s-91c0 · machine alpha · scope team · id m-9c01 · reply to m-3f2a",
    ]);
    expect({ labeled, finished, args }).toStrictEqual(before);
  });

  test.each([
    {
      count: 84,
      content: "界".repeat(42),
      preview: "界".repeat(42),
      takeHint: [],
      sendStatus: "Added to peer inbox",
    },
    {
      count: 85,
      content: `${"界".repeat(42)}a`,
      preview: `${"界".repeat(40)}...`,
      takeHint: ["  ctrl+o to expand"],
      sendStatus: "Added to peer inbox (ctrl+o to expand)",
    },
  ])(
    "previews a $count-cell body in compact send and take",
    ({ content, preview, takeHint, sendStatus }) => {
      expect(card("peers_send", value(admitted), { args: { content } })).toStrictEqual([
        preview,
        sendStatus,
      ]);
      expect(card("peers_take", value({ messages: [{ ...single, content }] }))).toStrictEqual([
        "1 message",
        "← s-91c0 · request",
        `  ${preview}`,
        ...takeHint,
      ]);
    },
  );

  test.each([
    {
      name: "short body",
      args: { content: "Please review this change" },
      compact: ["Please review this change", "Added to peer inbox"],
      expanded: ["Please review this change", "", "Added to peer inbox", "to s-4f2a · id m-3f2a"],
    },
    {
      name: "multiline body",
      args: sendBody,
      compact: ["First line", "Added to peer inbox (ctrl+o to expand)"],
      expanded: [
        "First line",
        "Second line",
        "",
        "Added to peer inbox",
        "to s-4f2a · id m-3f2a · request",
      ],
    },
    {
      name: "no body",
      args: {},
      compact: ["Added to peer inbox"],
      expanded: ["Added to peer inbox", "to s-4f2a · id m-3f2a"],
    },
  ])("shows admission separately from the $name", ({ args, compact, expanded }) => {
    const payload = value(admitted);
    const before = structuredClone({ args, payload });
    expect(card("peers_send", payload, { args })).toStrictEqual(compact);
    expect(card("peers_send", payload, { args, expanded: true })).toStrictEqual(expanded);
    expect({ args, payload }).toStrictEqual(before);
  });

  test.each([
    { name: "forbidden", outcome: forbidden, expected: "Not added to peer inbox · forbidden" },
    { name: "uncertain", outcome: unknown, expected: uncertain },
  ])("shows a $name delivery without implying admission", ({ outcome, expected }) => {
    expect(card("peers_send", value({ outcome }))).toStrictEqual([expected]);
    expect(card("peers_send", value({ outcome }), { expanded: true })).toStrictEqual([expected]);
  });

  test("renders clipboard, reset, C1 and image markup as authored text, not terminal actions", () => {
    const args = {
      content: "\u001b]52;c;unsafe\u0007 \u001b[0m \u009b31m 界😀é ![x](https://invalid.invalid)",
    };
    const text = String.raw`\u001b]52;c;unsafe\u0007 \u001b[0m \u009b31m 界😀é ![x](https://invalid.invalid)`;
    expect(card("peers_send", value(admitted), { args })).toStrictEqual([
      text,
      "Added to peer inbox",
    ]);
    expect(card("peers_send", value(admitted), { args, expanded: true })).toStrictEqual([
      text,
      "",
      "Added to peer inbox",
      "to s-4f2a · id m-3f2a",
    ]);
  });

  test("preserves the complete uncertainty warning at one column", () => {
    const warning = card("peers_send", value({ outcome: unknown }), { width: 1 });
    expect(warning.join("").replaceAll(" ", "")).toBe(
      "UNKNOWN—Deliveryuncertain;mayalreadybeinpeerinbox.Donotresendasnew.",
    );
    expect(warning.every((line) => visibleWidth(line) <= 1)).toBe(true);
  });

  test.each([
    { width: 0, lines: [] },
    {
      width: 1,
      lines: [
        "",
        "",
        "A",
        "",
        "A",
        "d",
        "d",
        "e",
        "d",
        "t",
        "o",
        "p",
        "e",
        "e",
        "r",
        "i",
        "n",
        "b",
        "o",
        "x",
      ],
    },
    { width: 2, lines: ["界", "A", "", "Ad", "de", "d", "to", "pe", "er", "in", "bo", "x"] },
  ])("wraps a wide grapheme and ASCII body at $width columns", ({ width, lines }) => {
    expect(
      card("peers_send", value({ outcome: { tag: "admitted" } }), {
        args: { content: "界A" },
        width,
        expanded: true,
      }),
    ).toStrictEqual(lines);
  });

  test.each([
    {
      name: "escaped label",
      label: "feat-model-routing\u001b[31m",
      target: String.raw`feat-model-routing\u001b[31m (s-4f2a)`,
    },
    { name: "blank label", label: " \t ", target: "s-4f2a" },
    { name: "48-cell label", label: "界".repeat(24), target: `${"界".repeat(24)} (s-4f2a)` },
    {
      name: "49-cell label",
      label: `${"界".repeat(24)}a`,
      target: `${"界".repeat(22)}... (s-4f2a)`,
    },
  ])(
    "decorates rather than replaces a live send or taken handle with $name",
    ({ label, target }) => {
      const args = { to: "s-4f2a", kind: "request" };
      const renderer = toolPresentation("peers_send", (handle) =>
        new Map([["s-4f2a", label]]).get(handle),
      );
      expect(
        renderer
          .renderCall(args, plain, { args, keyHint, expanded: false, isError: false })
          .render(100)
          .map((line) => displayed(line)),
      ).toStrictEqual([`peers_send → ${target} · request`]);
      expect(
        card("peers_send", value({ ...admitted, toLabel: label }), { labelForHandle: () => label }),
      ).toStrictEqual(["Added to peer inbox"]);
      expect(
        card(
          "peers_take",
          value({
            messages: [{ from: "s-4f2a", fromLabel: label, kind: "request", content: "body" }],
          }),
        ),
      ).toStrictEqual(["1 message", `← ${target} · request`, "  body"]);
    },
  );

  test.each([
    {
      name: "admission",
      outcome: admitted.outcome,
      label: "feat-model-routing",
      expected: "Added to peer inbox · feat-model-routing (s-4f2a)",
    },
    {
      name: "refusal",
      outcome: forbidden,
      label: "feat-model-routing",
      expected: "Not added to peer inbox · forbidden · feat-model-routing (s-4f2a)",
    },
    {
      name: "uncertainty",
      outcome: unknown,
      label: "feat-model-routing",
      expected: `${uncertain} · feat-model-routing (s-4f2a)`,
    },
    {
      name: "blank label",
      outcome: admitted.outcome,
      label: " \t ",
      expected: "Added to peer inbox",
    },
  ])("uses the stored recipient label without masking $name", ({ outcome, label, expected }) => {
    const payload = value({ to: "s-4f2a", toLabel: label, outcome });
    expect(card("peers_send", payload)).toStrictEqual([expected]);
    expect(card("peers_send", payload, { expanded: true })).toStrictEqual([expected, "to s-4f2a"]);
  });

  test("shows a discovered worktree label in the registered send call title", async () => {
    const fixture = toolSession();
    fixture.client.discover.mockResolvedValueOnce(
      result("discover", hexId(1), {
        tag: "ok",
        value: {
          peers: [{ peer: remotePeer(), label: "feat-model-routing", scopeIds: ["team"] }],
          watching: false,
        },
      }),
    );
    const listing = await fixture.run("peers_list");
    expect(listing.structuredContent).toStrictEqual({
      ok: true,
      peers: [
        {
          handle: "s-ed2e",
          label: "feat-model-routing",
          machine: "beta",
          self: false,
          restarted: false,
        },
      ],
    });
    const renderCall = fixture.tools.get("peers_send")?.renderCall;
    assert(isPeersCallRenderer(renderCall));
    const args = { to: "s-ed2e", kind: "request", content: "Review the change" };
    const title = renderCall(args, plain, { args, keyHint, expanded: false, isError: false });
    expect(title.render(100).map((line) => displayed(line))).toStrictEqual([
      "peers_send → feat-model-routing (s-ed2e) · request",
    ]);
  });

  test.each([
    {
      name: "peers_list",
      output: {
        ok: false,
        code: "unavailable",
        note: "Peers is not set up or not running in this session. Ask the user to run `/peers status`.",
      },
    },
    { name: "peers_send" },
    { name: "peers_take" },
  ])(
    "registers both $name renderers without changing its model failure result",
    async ({ name, output }) => {
      testClock();
      const recorder = toolRecorder();
      registerTools(recorder, () => undefined);
      expect(recorder.tools.get(name)).toMatchObject({
        renderCall: expect.any(Function) as unknown,
        renderResult: expect.any(Function) as unknown,
      });
      const note =
        "Peers is not set up or not running in this session. Ask the user to run `/peers status`.";
      await expect(recorder.run(name)).resolves.toStrictEqual({
        isError: true,
        details: { value: { tag: "error", code: "unavailable", note } },
        content: [{ type: "text", text: note }],
        ...Object.fromEntries(
          Object.entries({ structuredContent: output }).filter(([, entry]) => entry !== undefined),
        ),
      });
    },
  );
});
