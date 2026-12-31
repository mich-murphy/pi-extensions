import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  arrays,
  booleans,
  integers,
  just,
  maps,
  oneOf,
  record,
  recursive,
  sampledFrom,
  text,
} from "@hegeldev/hegel/generators";
import type { Schema } from "effect";
import { describe, test } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings.ts";
import { statusSummary, statusText, toolPresentation } from "../adapter/presentation.js";
import type { RenderPayload, StatusSnapshot } from "../adapter/presentation.js";
import { peer } from "./support/frames.js";

const theme = { fg: (_color: string, value: string) => value };
const bidi = /[\u202a-\u202e\u2066-\u2069]/u;
const unsafe = new RegExp(
  `[${String.fromCodePoint(0)}-${String.fromCodePoint(31)}${String.fromCodePoint(127)}-${String.fromCodePoint(159)}]|${bidi.source}`,
  "u",
);
const piReset = "\u001b[0m";
const clipboard = "\u001b]52;c;unsafe\u0007";
const hostile = [
  clipboard,
  "\u001b]0;window\u001b\\",
  "\u001b[31;1m",
  "\u009b31m",
  "\u0085\u009d",
  "a\u202eb\u2067c\u2069",
  "界😀é\n\t",
  "界😀é".repeat(35),
];
const printable = text({ maxSize: 40, alphabet: " abcdefghijklmnopqrstuvwxyz-0123456789界😀éé" });
const authored = oneOf(
  printable,
  sampledFrom(hostile),
  printable.map((prefix) => `${prefix}${clipboard}`),
);
const fields = sampledFrom([
  "to",
  "toLabel",
  "publisher",
  "from",
  "fromLabel",
  "machineId",
  "sessionId",
  "runtimeNonce",
  "machine",
  "label",
  "sender",
  "handle",
  "self",
  "restarted",
  "body",
  "content",
  "kind",
  "action",
  "key",
  "code",
  "tag",
  "title",
  "status",
  "scope",
  "limit",
  "waitSeconds",
  "peers",
  "messages",
  "value",
  "outcome",
  "resource",
  "id",
  "replyTo",
]);
const json = recursive<Schema.Json>(
  oneOf<Schema.Json>(just(null), booleans(), integers({ minValue: -5, maxValue: 5000 }), authored),
  (children) =>
    oneOf<Schema.Json>(
      arrays(children, { maxSize: 5 }),
      maps(fields, children, { maxSize: 6 }).map((entries) => Object.fromEntries(entries)),
    ),
  { maxDepth: 5, maxLeaves: 40 },
);
const argsGenerator = oneOf<Schema.Json>(
  json,
  record({ to: authored, kind: authored, content: authored }),
  record({ scope: authored, limit: authored, waitSeconds: json }),
);
const listed = record({
  handle: authored,
  label: authored,
  machine: authored,
  self: booleans(),
  restarted: booleans(),
});
const taken = record({
  from: authored,
  fromLabel: authored,
  kind: authored,
  status: authored,
  content: authored,
  sender: json,
});
const results = {
  peers_list: oneOf<Schema.Json>(json, record({ peers: arrays(listed, { maxSize: 5 }) })),
  peers_take: oneOf<Schema.Json>(json, record({ messages: arrays(taken, { maxSize: 5 }) })),
  peers_send: oneOf<Schema.Json>(
    json,
    record({
      to: authored,
      toLabel: authored,
      id: authored,
      outcome: record({ tag: authored, code: authored }),
    }),
  ),
};

function render(
  name: string,
  args: Schema.Json,
  payload: RenderPayload,
  width: number,
  isError: boolean,
  labelForHandle?: (handle: string) => string | undefined,
) {
  const renderer = toolPresentation(name, labelForHandle);
  return [false, true].map((expanded) => {
    const context = {
      args,
      expanded,
      isError,
      keyHint: (_key: string, hint: string) => `ctrl+o ${hint}`,
    };
    return {
      mode: expanded ? "expanded" : "compact",
      call: renderer.renderCall(args, theme, context).render(width),
      result: renderer
        .renderResult(payload, { expanded, isPartial: false }, theme, context)
        .render(width),
    };
  });
}

type Rendered = ReturnType<typeof render>;

function assertInertCards(width: number, rendered: Rendered) {
  const overWidth: Array<{ card: string; line: string }> = [];
  const activeControls: Array<{ card: string; line: string }> = [];
  for (const { mode, call, result } of rendered) {
    for (const [part, lines] of Object.entries({ call, result })) {
      for (const line of lines) {
        const row = { card: `${mode} ${part}`, line };
        if (visibleWidth(line) > width) {
          overWidth.push(row);
        }
        if (unsafe.test(line.replaceAll(piReset, ""))) {
          activeControls.push(row);
        }
      }
    }
  }
  assert.deepEqual(
    { overWidth: overWidth.slice(0, 3), activeControls: activeControls.slice(0, 3) },
    { overWidth: [], activeControls: [] },
  );
}

const handle = "s-4f2a";
const labelText = text({ maxSize: 64, alphabet: " alpha-z0123456789界😀é" });
const labels = oneOf(
  labelText,
  sampledFrom(["", " \t ", "界".repeat(24), "界".repeat(25)]),
  labelText.map((name) => `${name}\u009b31m\u2067${clipboard}`),
);
const labelWidths = oneOf(integers({ minValue: 9, maxValue: 100 }), sampledFrom([8, 24, 100]));
const bodyWidths = integers({ minValue: 10, maxValue: 100 });
const outcomes = sampledFrom([
  { tag: "admitted" },
  { tag: "not_admitted", code: "forbidden" },
  { tag: "unknown", code: "unavailable" },
] as const);
const prefixes = {
  admitted: "Added to peer inbox",
  not_admitted: "Not added to peer inbox · forbidden",
  unknown: "UNKNOWN — Delivery uncertain; may already be in peer inbox. Do not resend as new.",
};

function assertIdentity(line: string, arrow: string, decorated: boolean) {
  if (!decorated) {
    assert.equal(line, `${arrow} ${handle} · request`);
    return;
  }
  const start = `${arrow} `;
  const end = ` (${handle}) · request`;
  assert(line.startsWith(start) && line.endsWith(end), line);
  const label = line.slice(start.length, -end.length);
  assert(visibleWidth(label) > 0 && visibleWidth(label) <= 48, line);
}

function assertWideLabel(
  width: number,
  label: string,
  live: boolean,
  expectedPrefix: string,
  visible: Rendered,
  takenCards: Rendered,
) {
  if (width !== 100) {
    return;
  }
  const decorated = label.trim().length > 0;
  const take = takenCards[0]?.result[1]?.trimEnd() ?? "";
  assertIdentity(take, "←", decorated);
  const compact = visible[0];
  assert(compact);
  assertIdentity(compact.call.join(" ").trimEnd(), "peers_send →", live && decorated);
  const result = compact.result[0]?.trimEnd() ?? "";
  assert(result.startsWith(expectedPrefix), result);
  const replayed = !live && decorated;
  assert.equal(
    result.includes(`(${handle})`) || compact.result.some((line) => line.includes(`(${handle})`)),
    replayed,
  );
  if (!replayed) {
    assert.equal(result, expectedPrefix);
  }
}

function assertSendBudget(width: number, rendered: Rendered) {
  const compact = rendered[0];
  assert(compact);
  assert(
    compact.call.length <= 12,
    `compact call used ${compact.call.length} lines at width ${width}`,
  );
  assert(
    compact.result.length <= 24,
    `compact result used ${compact.result.length} lines at width ${width}`,
  );
}

function labelLookup(live: boolean, label: string) {
  return live ? () => label : undefined;
}

function optionalSnapshot(present: boolean, snapshot: StatusSnapshot) {
  return present ? snapshot : undefined;
}

const statusAuthored = oneOf(
  text({ maxSize: 40, alphabet: " αβ界😀0123456789\t\n" }),
  sampledFrom(hostile),
);
const internal =
  /\b(?:nonce|generation|receipts?|operations?|relations?|guarded|registration|CAS|ledger|floor|projection)\b/iu;

function assertStatus(snapshot: StatusSnapshot | undefined, diagnostic: string, inMenu: boolean) {
  const { technical, ...summary } = statusSummary(snapshot, diagnostic, { inMenu });
  const primary = statusText({ ...summary, technical: [] });
  assert(!unsafe.test(primary.replaceAll("\n", "")), primary);
  assert(!internal.test(primary), primary);
  assert(!unsafe.test(technical.join("")), JSON.stringify(technical));
  assert(!primary.includes("Technical details:"), primary);
}

describe("Peers display safety", () => {
  test("malformed tool calls and cards fit and cannot execute embedded controls", () => {
    assertHegel(propertySettings(), (tc) => {
      const name = tc.draw(sampledFrom(["peers_list", "peers_send", "peers_take"] as const));
      const args = tc.draw(argsGenerator);
      const raw = tc.draw(results[name]);
      const isError = tc.draw(booleans());
      const width = tc.draw(integers({ minValue: 10, maxValue: 200 }));
      const payload = {
        details: { value: raw },
        content: [{ type: "text", text: "fallback" }],
      } satisfies RenderPayload;
      assertInertCards(width, render(name, args, payload, width, isError));
    });
  });

  test("send body wrapping is inert, bounded in compact view and leaves inputs unchanged", () => {
    assertHegel(propertySettings(), (tc) => {
      const width = tc.draw(bodyWidths);
      const repetitions = tc.draw(integers({ minValue: 1, maxValue: 50 }));
      const codepoint = tc.draw(integers({ minValue: 0, maxValue: 159 }));
      const content =
        `${String.fromCodePoint(codepoint)}${clipboard}\n\t界😀é ![x](https://invalid.invalid) `.repeat(
          repetitions,
        );
      const args = { to: handle, kind: "request", content };
      const payload = {
        details: { value: { to: handle, id: "m-3f2a", outcome: { tag: "admitted" } } },
      };
      const before = structuredClone({ args, payload });
      const visible = render("peers_send", args, payload, width, false);
      assertInertCards(width, visible);
      assertSendBudget(width, visible);
      assert.deepEqual({ args, payload }, before);
    });
  });

  test.each([1, 2])("hostile body and labels stay inert at %i columns", (width) => {
    const args = { to: handle, content: `界😀é\u009b31m${clipboard}\na` };
    const payload = {
      details: { value: { to: handle, toLabel: `界${clipboard}`, outcome: { tag: "admitted" } } },
    };
    const visible = render("peers_send", args, payload, width, false);
    assertInertCards(width, visible);
    assertSendBudget(width, visible);
  });

  test("hostile and wide labels wrap without becoming terminal controls or hiding the handle", () => {
    assertHegel(propertySettings(), (tc) => {
      const label = tc.draw(labels);
      const live = tc.draw(booleans());
      const outcome = tc.draw(outcomes);
      const width = tc.draw(labelWidths);
      const args = { to: handle, kind: "request" };
      const payload = { details: { value: { to: handle, toLabel: label, outcome } } };
      const lookup = labelLookup(live, label);
      const visible = render("peers_send", args, payload, width, false, lookup);
      const takenCards = render(
        "peers_take",
        {},
        {
          details: {
            value: {
              messages: [{ from: handle, fromLabel: label, kind: "request", content: "body" }],
            },
          },
        },
        width,
        false,
      );
      assertInertCards(width, [...visible, ...takenCards]);
      assertWideLabel(width, label, live, prefixes[outcome.tag], visible, takenCards);
    });
  });

  test("status text keeps authored controls inert and internal vocabulary out of primary rows", () => {
    assertHegel(propertySettings(), (tc) => {
      const present = tc.draw(booleans());
      const enabled = tc.draw(booleans());
      const status = tc.draw(
        oneOf(
          sampledFrom([
            "connected",
            "activation_pending",
            "activation_unconfirmed",
            "gateway_outdated",
          ]),
          authored,
        ),
      );
      const machineId = tc.draw(statusAuthored);
      const scopes = tc.draw(arrays(statusAuthored, { maxSize: 6 }));
      const diagnostic = tc.draw(
        oneOf(sampledFrom(["enabled", "participation disabled", "configuration failed"]), authored),
      );
      const inMenu = tc.draw(booleans());
      assertStatus(
        optionalSnapshot(present, { enabled, status, peer: peer({ machineId }), scopes }),
        diagnostic,
        inMenu,
      );
    });
  });
});
