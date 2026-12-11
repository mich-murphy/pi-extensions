import type {
  AgentToolResult,
  KeybindingHints,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Schema } from "effect";
import type { PeerRef } from "../protocol/schema.js";
import { visibleText } from "./config.js";
import type { LinkState } from "./links.js";

const UNCERTAIN =
  "UNKNOWN — Delivery uncertain; may already be in peer inbox. Do not resend as new.";

const PREVIEW_WIDTH = 84;
const isString = Schema.is(Schema.String);
const isText = Schema.is(Schema.Union([Schema.String, Schema.Number]));

type PresentationTheme = Pick<Theme, "fg"> & Partial<Pick<Theme, "bold">>;
type LabelLookup = (handle: string) => string | undefined;

type DeliveryStatus = {
  readonly text: string;
  readonly tone: "warning" | "muted" | "toolOutput";
  readonly critical: boolean;
};

type RenderedResult = {
  readonly lines: Array<string>;
  readonly primary: string;
};

function bold(theme: PresentationTheme, value: string): string {
  return theme.bold === undefined ? value : theme.bold(value);
}

function isArray(value: Schema.Json | undefined): value is Schema.JsonArray {
  return Array.isArray(value);
}

function fields(value: Schema.Json | undefined): Schema.JsonObject {
  return typeof value === "object" && value !== null && !isArray(value) ? value : {};
}

function items(value: Schema.Json | undefined): ReadonlyArray<Schema.Json> {
  return isArray(value) ? value : [];
}

function text(value: Schema.Json | undefined, fallback = "…"): string {
  return isText(value) ? String(value) : fallback;
}

function preview(value: Schema.Json | undefined, fallback = "…", width = 96): string {
  return truncateToWidth(visibleText(text(value, fallback)).replaceAll(/\s+/gu, " "), width);
}

function cleanTag(label: Schema.Json | undefined): string {
  return isString(label) ? preview(label, "", 48).trim() : "";
}

function peerIdentity(
  handle: Schema.Json | undefined,
  label: Schema.Json | undefined,
  theme: PresentationTheme,
): string {
  const shown = preview(handle);
  const tag = cleanTag(label);

  return tag.length > 0
    ? `${theme.fg("accent", tag)} ${theme.fg("dim", `(${shown})`)}`
    : theme.fg("accent", shown);
}

function bodyLines(value: Schema.Json | undefined): Array<string> {
  return isText(value) ? visibleText(String(value)).replaceAll("\t", "  ").split("\n") : [];
}

function firstBodyLine(lines: ReadonlyArray<string>): string {
  const first = lines.map((line) => line.trim()).find((line) => line.length > 0);

  return truncateToWidth(first ?? "…", PREVIEW_WIDTH);
}

function hasHiddenBody(lines: ReadonlyArray<string>): boolean {
  if (lines.length > 1) {
    return true;
  }

  return lines[0] !== undefined && visibleWidth(lines[0].trim()) > PREVIEW_WIDTH;
}

function deliveryStatus(value: Schema.Json | undefined): DeliveryStatus {
  const outcome = fields(value);

  if (outcome.tag === "unknown") {
    return { text: UNCERTAIN, tone: "warning", critical: true };
  }

  if (outcome.tag === "admitted") {
    return { text: "Added to peer inbox", tone: "muted", critical: false };
  }

  if (outcome.tag === "not_admitted") {
    return {
      text: `Not added to peer inbox · ${preview(outcome.code)}`,
      tone: "warning",
      critical: false,
    };
  }

  return {
    text: `Outcome unavailable · ${preview(outcome.code ?? outcome.tag)}`,
    tone: "toolOutput",
    critical: false,
  };
}

function takeCallDetail(args: Schema.JsonObject): string {
  const limit = preview(args.limit, "4");
  const wait = args.waitSeconds;

  if ((typeof wait === "number" && wait > 0) || (isString(wait) && Number(wait) > 0)) {
    return `waiting up to ${preview(wait)}s · limit ${limit}`;
  }

  return `up to ${limit} messages`;
}

function renderCallLine(
  name: string,
  args: Schema.JsonObject,
  theme: PresentationTheme,
  labelForHandle?: LabelLookup,
): string {
  const title = theme.fg("toolTitle", bold(theme, preview(name)));

  switch (name) {
    case "peers_send": {
      const targetLabel = isString(args.to) ? labelForHandle?.(args.to) : undefined;
      const kind =
        args.kind === undefined ? "" : ` ${theme.fg("muted", `· ${preview(args.kind)}`)}`;

      return `${title} ${theme.fg("muted", "→")} ${peerIdentity(args.to, targetLabel, theme)}${kind}`;
    }

    case "peers_take": {
      return `${title} ${theme.fg("muted", takeCallDetail(args))}`;
    }

    case "peers_list": {
      const scope =
        args.scope === undefined ? "" : ` ${theme.fg("muted", `scope ${preview(args.scope)}`)}`;

      return `${title}${scope}`;
    }

    default: {
      return title;
    }
  }
}

function sendMetadata(result: Schema.JsonObject, args: Schema.JsonObject): string {
  const parts = [
    ...(result.to === undefined ? [] : [`to ${preview(result.to)}`]),
    ...(result.id === undefined ? [] : [`id ${preview(result.id)}`]),
    ...(args.kind === undefined ? [] : [preview(args.kind)]),
  ];

  return parts.join(" · ");
}

function replayedRecipient(
  result: Schema.JsonObject,
  theme: PresentationTheme,
  labelForHandle?: LabelLookup,
): string {
  const liveLabel = isString(result.to) ? labelForHandle?.(result.to) : undefined;

  if (liveLabel !== undefined || cleanTag(result.toLabel).length === 0) {
    return "";
  }

  return ` · ${peerIdentity(result.to, result.toLabel, theme)}`;
}

function renderSendResult(
  result: Schema.JsonObject,
  args: Schema.JsonObject,
  expanded: boolean,
  theme: PresentationTheme,
  context: RenderContext,
  labelForHandle?: LabelLookup,
): RenderedResult {
  const status = deliveryStatus(result.outcome);
  const recipient = replayedRecipient(result, theme, labelForHandle);
  const statusLine = `${theme.fg(status.tone, status.text)}${recipient}`;
  const content = isString(args.content) && args.content.length > 0 ? bodyLines(args.content) : [];

  if (expanded) {
    const meta = sendMetadata(result, args);

    return {
      lines: [
        ...content.map((line) => theme.fg("toolOutput", line)),
        ...(content.length > 0 ? [""] : []),
        statusLine,
        ...(meta.length > 0 ? [theme.fg("dim", meta)] : []),
      ],
      primary: status.text,
    };
  }

  const hint = hasHiddenBody(content)
    ? ` ${theme.fg("dim", `(${context.keyHint("app.tools.expand", "to expand")})`)}`
    : "";

  const lines =
    content.length > 0
      ? [theme.fg("toolOutput", firstBodyLine(content)), `${statusLine}${hint}`]
      : [statusLine];

  return {
    lines,
    primary: status.critical ? lines.join("\n") : status.text,
  };
}

function takeMetadata(taken: Schema.JsonObject): string {
  const sender = fields(taken.sender);

  return [
    ...(taken.from === undefined ? [] : [`from ${preview(taken.from)}`]),
    ...(sender.machineId === undefined ? [] : [`machine ${preview(sender.machineId)}`]),
    ...(taken.scopeId === undefined ? [] : [`scope ${preview(taken.scopeId)}`]),
    ...(taken.id === undefined ? [] : [`id ${preview(taken.id)}`]),
    ...(taken.replyTo === undefined ? [] : [`reply to ${preview(taken.replyTo)}`]),
  ].join(" · ");
}

function takeHiddenHint(
  lines: ReadonlyArray<string>,
  theme: PresentationTheme,
  context: RenderContext,
): string {
  const extra = lines.length - 1;

  if (extra > 0) {
    const noun = extra === 1 ? "line" : "lines";

    return `  ${theme.fg("muted", `... (${extra} more ${noun},`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
  }

  return `  ${theme.fg("dim", context.keyHint("app.tools.expand", "to expand"))}`;
}

function renderTakenMessage(
  entry: Schema.Json,
  expanded: boolean,
  theme: PresentationTheme,
  context: RenderContext,
): Array<string> {
  const taken = fields(entry);
  const kindParts = [
    preview(taken.kind),
    ...(taken.status === undefined ? [] : [preview(taken.status)]),
  ].join(" · ");
  const header = `${theme.fg("muted", "←")} ${peerIdentity(taken.from, taken.fromLabel, theme)} ${theme.fg("muted", `· ${kindParts}`)}`;
  const content = bodyLines(taken.content);

  if (expanded) {
    const meta = takeMetadata(taken);

    return [
      header,
      ...(content.length > 0
        ? content.map((line) => `  ${theme.fg("toolOutput", line)}`)
        : [`  ${theme.fg("toolOutput", "…")}`]),
      ...(meta.length > 0 ? [`  ${theme.fg("dim", meta)}`] : []),
    ];
  }

  return [
    header,
    `  ${theme.fg("toolOutput", firstBodyLine(content))}`,
    ...(hasHiddenBody(content) ? [takeHiddenHint(content, theme, context)] : []),
  ];
}

function renderTakeResult(
  value: Schema.JsonObject,
  expanded: boolean,
  theme: PresentationTheme,
  context: RenderContext,
): RenderedResult {
  if (!Array.isArray(value.messages)) {
    return { lines: [theme.fg("toolOutput", "Inbox result unavailable")], primary: "" };
  }

  const messages = items(value.messages);
  const count = `${messages.length} ${messages.length === 1 ? "message" : "messages"}`;
  const visible = expanded ? messages : messages.slice(0, 3);
  const extra = messages.length - visible.length;

  const overflow =
    extra > 0
      ? [
          `  ${theme.fg("muted", `... (${extra} more ${extra === 1 ? "message" : "messages"},`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
        ]
      : [];

  return {
    lines: [
      theme.fg("muted", count),
      ...visible.flatMap((entry) => renderTakenMessage(entry, expanded, theme, context)),
      ...overflow,
    ],
    primary: count,
  };
}

function renderListedPeer(entry: Schema.Json, theme: PresentationTheme): string {
  const listed = fields(entry);
  const tag = cleanTag(listed.label);
  const primary = theme.fg("accent", tag.length > 0 ? tag : preview(listed.handle));
  const marks = [
    ...(listed.self === true ? [theme.fg("success", "(you)")] : []),
    ...(listed.restarted === true ? [theme.fg("warning", "(restarted)")] : []),
    ...(listed.linkDown === true ? [theme.fg("warning", "(link down)")] : []),
  ];
  const metaParts = [
    ...(tag.length > 0 ? [preview(listed.handle)] : []),
    ...(listed.machine === undefined ? [] : [preview(listed.machine)]),
  ];
  const markText = marks.length === 0 ? "" : ` ${marks.join(" ")}`;
  const metaText =
    metaParts.length === 0 ? "" : ` ${theme.fg("dim", `· ${metaParts.join(" · ")}`)}`;

  return `  ${primary}${markText}${metaText}`;
}

function renderListResult(
  value: Schema.JsonObject,
  expanded: boolean,
  theme: PresentationTheme,
  context: RenderContext,
): RenderedResult {
  if (!Array.isArray(value.peers)) {
    return { lines: [theme.fg("toolOutput", "Discovery result unavailable")], primary: "" };
  }

  const peers = items(value.peers);
  const count = `${peers.length} ${peers.length === 1 ? "peer" : "peers"}`;
  const visible = expanded ? peers : peers.slice(0, 3);
  const extra = peers.length - visible.length;

  const overflow =
    extra > 0
      ? [
          `  ${theme.fg("muted", `... (${extra} more,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
        ]
      : [];

  return {
    lines: [
      `${theme.fg("muted", count)} ${theme.fg("dim", "· presence only · labels are self-reported")}`,
      ...visible.map((entry) => renderListedPeer(entry, theme)),
      ...overflow,
    ],
    primary: count,
  };
}

function fallbackResultLines(
  result: RenderPayload | undefined,
  theme: PresentationTheme,
  tone: "error" | "toolOutput",
): Array<string> {
  return [
    theme.fg(tone, "Result unavailable"),
    ...(result?.content ?? []).flatMap((part) =>
      part.type === "text" ? [theme.fg(tone, preview(part.text))] : [],
    ),
  ];
}

function renderStructuredResult(
  name: string,
  raw: Schema.Json,
  expanded: boolean,
  theme: PresentationTheme,
  context: RenderContext,
  labelForHandle?: LabelLookup,
): RenderedResult {
  const result = fields(raw);

  if (result.tag === "error") {
    const reason = `Failed · ${preview(result.code)}${result.resource === undefined ? "" : ` · ${preview(result.resource)}`}`;

    return { lines: [theme.fg("error", reason)], primary: reason };
  }

  if (name === "peers_send") {
    return renderSendResult(result, fields(context.args), expanded, theme, context, labelForHandle);
  }

  const value = result.tag === "ok" ? fields(result.value) : result;

  if (name === "peers_take") {
    return renderTakeResult(value, expanded, theme, context);
  }

  if (name === "peers_list") {
    return renderListResult(value, expanded, theme, context);
  }

  return { lines: [theme.fg("toolOutput", "Result unavailable")], primary: "" };
}

function component(content: string, expanded: boolean, primary = ""): Text {
  const output = new Text(content, 0, 0);
  const render = output.render.bind(output);
  output.render = (width) => {
    if (width < 1) {
      return [];
    }

    const lines = render(width).map((line) => truncateToWidth(line, width, ""));

    if (expanded) {
      return lines;
    }

    const budget = Math.max(12, new Text(primary, 0, 0).render(width).length + 1);

    return lines.length <= budget
      ? lines
      : [...lines.slice(0, budget - 1), truncateToWidth("… expand for details", width)];
  };

  return output;
}

export type RenderPayload = Partial<
  Pick<AgentToolResult<{ value?: Schema.Json }>, "details" | "content">
>;

export type RenderContext = Pick<KeybindingHints, "keyHint"> & {
  readonly args: Schema.Json | undefined;
  readonly expanded: boolean;
  readonly isError: boolean;
};

export function toolPresentation(
  name: string,
  labelForHandle?: (handle: string) => string | undefined,
) {
  return {
    renderCall(
      args: Schema.Json | undefined,
      theme: Pick<Theme, "fg"> & Partial<Pick<Theme, "bold">>,
      context: RenderContext,
    ) {
      return component(renderCallLine(name, fields(args), theme, labelForHandle), context.expanded);
    },
    renderResult(
      result: RenderPayload | undefined,
      options: ToolRenderResultOptions,
      theme: Pick<Theme, "fg"> & Partial<Pick<Theme, "bold">>,
      context: RenderContext,
    ) {
      if (options.isPartial) {
        return component(theme.fg("muted", "In progress · outcome not final"), options.expanded);
      }

      const raw = result?.details?.value;
      const tone = context.isError ? "error" : "toolOutput";

      const rendered =
        raw === undefined
          ? { lines: fallbackResultLines(result, theme, tone), primary: "" }
          : renderStructuredResult(name, raw, options.expanded, theme, context, labelForHandle);

      const lines = context.isError
        ? [theme.fg("error", "Failed · tool execution error"), ...rendered.lines]
        : rendered.lines;

      return component(lines.join("\n"), options.expanded, rendered.primary);
    },
  };
}

const ACTIVATION_PENDING_DETAILS: ReadonlyArray<string> = [
  "Saved but not active yet. Passive reconnect never restarts a gateway; nothing is resent.",
  "/peers setup, then Activate saved configuration, restarts it once.",
  "Existing sessions may still use old trust.",
];

export type StatusSnapshot = {
  readonly enabled?: boolean;
  readonly status?: string;
  readonly peer?: PeerRef;
  readonly scopes?: ReadonlyArray<string>;
  readonly watching?: boolean;
  readonly inboxMessages?: number;
  readonly inboxBytes?: number;
  readonly receipts?: number;
  readonly operations?: number;
  readonly relations?: number;
  readonly notice?: string;
  readonly waiting?: boolean;
  readonly links?: ReadonlyArray<LinkState>;
};

export function diagnostics(status: StatusSnapshot | undefined, diagnostic: string): string {
  if (status === undefined) {
    const reason =
      diagnostic === "enabled" ? "runtime unavailable" : diagnostic.replace(/^not enabled\s*/u, "");

    return `Session communication: not enabled${reason.length > 0 ? ` · ${visibleText(reason)}` : ""}`;
  }

  const { peer } = status;

  return [
    `Session communication: ${status.enabled === true ? "enabled" : "not enabled"} · ${preview(status.status)}`,
    ...(status.status === "activation_pending" || status.status === "activation_unconfirmed"
      ? ACTIVATION_PENDING_DETAILS
      : []),
    `Exact runtime: machine=${visibleText(text(peer?.machineId))} session=${visibleText(text(peer?.sessionId))} nonce=${visibleText(text(peer?.runtimeNonce))}`,
    `Scopes: ${
      (status.scopes ?? [])
        .slice(0, 4)
        .map((scope) => preview(scope))
        .join(", ") || "none"
    } · watch=${status.watching === true ? "active" : "off"}`,
    `Inbox: ${text(status.inboxMessages, "0")} messages / ${text(status.inboxBytes, "0")} bytes · receipts=${text(status.receipts, "0")} · operations=${text(status.operations, "0")} · relations=${text(status.relations, "0")}`,
    `Wake notice: ${preview(status.notice)} · inbox admission does not imply reading or work completion.`,
  ].join("\n");
}

export type StatusState = "off" | "connected" | "pending" | "unavailable" | "failed";

export type StatusSummary = {
  readonly state: StatusState;
  readonly headline: string;
  readonly rows: Array<[label: string, value: string]>;
  readonly next?: string;
  readonly technical: Array<string>;
};

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function plain(value: string | undefined, limit = 64): string {
  const flat = visibleText(text(value, "")).replaceAll(/\s+/gu, " ").trim();
  const characters = Array.from(graphemes.segment(flat), (part) => part.segment);

  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : flat;
}

function tally(value: number | undefined): number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function plural(amount: number, one: string, many: string): string {
  return `${amount} ${amount === 1 ? one : many}`;
}

function runtimeTechnical(status: StatusSnapshot): Array<string> {
  const { peer } = status;
  const notice = text(status.notice, "none");

  return [
    `Runtime status: ${plain(status.status, 96) || "unknown"}`,
    `Exact runtime: machine=${plain(peer?.machineId, 96)} session=${plain(peer?.sessionId, 96)} nonce=${plain(peer?.runtimeNonce, 96)}`,
    `Inbox: ${tally(status.inboxMessages)} messages / ${tally(status.inboxBytes)} bytes · receipts=${tally(status.receipts)} · operations=${tally(status.operations)} · relations=${tally(status.relations)}`,
    `Wake notice: ${plain(notice, 96)} · inbox admission does not imply reading or work completion.`,
  ];
}

export type PresentationOptions = { readonly inMenu?: boolean };

function setupStep(options: PresentationOptions, purpose: string): string {
  return options.inMenu === true ? `Choose Setup ${purpose}.` : `Run /peers setup ${purpose}.`;
}

function offline(diagnostic: string, options: PresentationOptions): StatusSummary {
  const technical = [`Diagnostic: ${plain(diagnostic, 400) || "none"}`];

  if (diagnostic === "enabled") {
    return {
      state: "unavailable",
      headline: "Peers is unavailable in this session",
      rows: [],
      next: "Run /peers reconnect. If that fails, run /peers doctor.",
      technical,
    };
  }

  if (diagnostic.includes("failed")) {
    return {
      state: "failed",
      headline: "Peers could not start in this session",
      rows: [],
      next: "Run /peers doctor to see what to fix, then /peers reconnect.",
      technical,
    };
  }

  if (diagnostic === "participation disabled") {
    return {
      state: "off",
      headline: "Peers is turned off",
      rows: [],
      next: setupStep(options, "to turn it back on"),
      technical,
    };
  }

  return {
    state: "off",
    headline: "Peers is not set up",
    rows: [],
    next: setupStep(options, "to connect this session to others"),
    technical,
  };
}

export function statusSummary(
  status: StatusSnapshot | undefined,
  diagnostic: string,
  options: PresentationOptions = {},
): StatusSummary {
  if (status === undefined) {
    return offline(diagnostic, options);
  }

  const technical = runtimeTechnical(status);

  if (status.enabled === false) {
    return {
      state: "off",
      headline: "Peers is turned off",
      rows: [],
      next: setupStep(options, "to turn it back on"),
      technical,
    };
  }

  const machine = plain(status.peer?.machineId) || "this machine";

  const scopes = (status.scopes ?? [])
    .slice(0, 4)
    .map((scope) => plain(scope))
    .filter((scope) => scope.length > 0);

  const inbox = tally(status.inboxMessages);

  const rows: Array<[string, string]> = [
    ["Machine", machine],
    ["Scopes", scopes.join(", ") || "none"],
    [
      "Peers seen",
      status.watching === true ? "Watching for other sessions" : "Unknown — not watching",
    ],
    ["Inbox", inbox === 0 ? "Empty" : `${plural(inbox, "message", "messages")} waiting`],
    ...linkRows(status.links),
  ];

  return liveSummary(
    text(status.status, "disconnected"),
    { machine, scopes, rows, technical },
    options,
  );
}

const LINK_WORDS: Record<LinkState["state"], string> = {
  up: "Up",
  down: "Down — sends to it fail at once; the gateway keeps retrying",
  probing: "Reconnecting",
};

function clock(value: number | undefined): string {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? new Date(value).toISOString().slice(11, 19)
    : "";
}

function linkRows(value: ReadonlyArray<LinkState> = []): Array<[string, string]> {
  return value.flatMap((link) => {
    const machine = plain(link.machineId, 32);
    const word = LINK_WORDS[link.state];

    if (machine.length === 0) {
      return [];
    }

    const since = clock(link.since);
    const next = clock(link.nextProbe);

    const detail = [
      ...(since.length > 0 ? [`since ${since} UTC`] : []),
      ...(next.length > 0 ? [`next try ${next} UTC`] : []),
    ];

    const row: [string, string] = [
      `Link to ${machine}`,
      detail.length === 0 ? word : `${word} (${detail.join(", ")})`,
    ];

    return [row];
  });
}

type LiveFacts = {
  readonly machine: string;
  readonly scopes: ReadonlyArray<string>;
  readonly rows: Array<[string, string]>;
  readonly technical: Array<string>;
};

function liveSummary(code: string, facts: LiveFacts, options: PresentationOptions): StatusSummary {
  if (code === "connected") {
    return connectedSummary(facts);
  }

  if (code === "activation_pending" || code === "activation_unconfirmed") {
    return pendingSummary(code === "activation_pending", facts, options);
  }

  if (code === "gateway_outdated") {
    return {
      state: "unavailable",
      headline: "The running gateway is an older version",
      rows: facts.rows,
      next: setupStep(options, "to restart it"),
      technical: facts.technical,
    };
  }

  return {
    state: "unavailable",
    headline: "Peers is unavailable right now",
    rows: facts.rows,
    next: "Run /peers reconnect. If it keeps failing, run /peers doctor.",
    technical: facts.technical,
  };
}

function connectedSummary({ machine, scopes, rows, technical }: LiveFacts): StatusSummary {
  const scopeText =
    scopes.length === 0
      ? ""
      : ` · ${scopes.length === 1 ? "scope" : "scopes"} ${scopes.join(", ")}`;

  return {
    state: "connected",
    headline: `Connected as ${machine}${scopeText}`,
    rows,
    next: "Open another Pi session to collaborate.",
    technical,
  };
}

function pendingSummary(
  waiting: boolean,
  { rows, technical }: LiveFacts,
  options: PresentationOptions,
): StatusSummary {
  return {
    state: "pending",
    headline: waiting
      ? "Settings saved · waiting for the gateway to restart"
      : "Settings saved · not yet confirmed by the gateway",
    rows,
    next: waiting
      ? setupStep(options, "and then Activate saved configuration")
      : `Run /peers reconnect. If it still waits, ${setupStep(options, "to activate").replace(/^./u, (first) => first.toLowerCase())}`,
    technical: [...technical, ...ACTIVATION_PENDING_DETAILS],
  };
}

export function statusText(summary: StatusSummary): string {
  return [
    summary.headline,
    ...summary.rows.map(([label, value]) => `${label}: ${value}`),
    ...(summary.next === undefined ? [] : [`Next: ${summary.next}`]),
    ...(summary.technical.length === 0
      ? []
      : ["Technical details:", ...summary.technical.map((line) => `  ${line}`)]),
  ].join("\n");
}

export type FooterTone = "dim" | "success" | "accent" | "muted" | "warning" | "error";

export type FooterTheme = { fg: (color: FooterTone, text: string) => string };

export type FooterState =
  | "connected"
  | "waiting"
  | "setting_up"
  | "activation_pending"
  | "offline"
  | "setup_failed";

const FOOTER_PARTS: Record<FooterState, ReadonlyArray<readonly [FooterTone, string]>> = {
  connected: [["success", "✓"]],
  waiting: [
    ["success", "✓"],
    ["muted", " waiting…"],
  ],
  setting_up: [["muted", "⋯ setting up"]],
  activation_pending: [["warning", "! activation pending"]],
  offline: [["warning", "✕ offline"]],
  setup_failed: [["error", "✕ setup failed"]],
};

function styled(parts: ReadonlyArray<readonly [FooterTone, string]>, theme?: FooterTheme): string {
  return [["dim", "peers "] as const, ...parts]
    .map(([tone, part]) => (theme === undefined ? part : theme.fg(tone, part)))
    .join("");
}

export function footerLine(state: FooterState, theme?: FooterTheme): string {
  return styled(FOOTER_PARTS[state], theme);
}

function downLinks(value: ReadonlyArray<LinkState> = []): Array<readonly [FooterTone, string]> {
  const down = value.flatMap((link) => {
    if (link.state === "down" || link.state === "probing") {
      const machine = plain(link.machineId, 32);

      return machine.length > 0 ? [machine] : [];
    }

    return [];
  });

  if (down.length === 0) {
    return [];
  }

  const [only] = down;

  return [["warning", down.length === 1 ? ` ! ${only} down` : ` ! ${down.length} links down`]];
}

export function footerStatus(
  status: StatusSnapshot | undefined,
  configured: boolean,
  theme?: FooterTheme,
): string | undefined {
  if (!configured) {
    return undefined;
  }

  if (status === undefined) {
    return footerLine("setup_failed", theme);
  }

  const code = status.status;

  if (code === "connected") {
    const unread = tally(status.inboxMessages);

    const base =
      unread > 0
        ? [["accent", `● ${unread}`] as const]
        : FOOTER_PARTS[status.waiting === true ? "waiting" : "connected"];

    return styled([...base, ...downLinks(status.links)], theme);
  }

  return footerLine(
    code === "activation_pending" || code === "activation_unconfirmed"
      ? "activation_pending"
      : "offline",
    theme,
  );
}
