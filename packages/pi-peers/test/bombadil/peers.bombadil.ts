import { always, eventually } from "@antithesishq/bombadil";
import type { Formula } from "@antithesishq/bombadil";
import { CharSet } from "@antithesishq/bombadil/actions";
import { actions, extract, weighted } from "@antithesishq/bombadil/terminal";
import type { ActionTemplate, State } from "@antithesishq/bombadil/terminal";
import { typeFromSet } from "@antithesishq/bombadil/terminal/defaults/actions";
import { screenRows } from "../../../../test-support/bombadil-screen.ts";
import { settledScreens } from "./settled-screen.ts";

export { noReplacementChars } from "@antithesishq/bombadil/terminal/defaults/properties";

const TOKEN = /peer-msg-\d+/gu;
const INBOX = /inbox admitted=(?<admitted>\d*) taken=(?<taken>\d*) phase=(?<phase>\w+)/u;
const BURST = "12345678";
const PROBE = /peers-probe taken=(?<taken>\d+) dup=(?<dup>\S+) final=(?<final>yes|no)/u;

const settledRows = settledScreens(screenRows);
const settled = extract((state: State) => settledRows(state).settled);

const view = extract((state: State) => {
  const rows = settledRows(state).screen;
  const status = rows.find((row) => row.trimStart().startsWith("Runtime status:")) ?? null;

  const nonce =
    rows.map((row) => /nonce=(?<nonce>[0-9a-f]{32})/u.exec(row)?.groups?.nonce).find(Boolean) ??
    null;

  const probe = rows.map((row) => PROBE.exec(row)?.groups).find(Boolean);
  const peerRows = rows.filter((row) => row.includes("peer-msg-") && !PROBE.test(row));

  return {
    status,
    nonce,
    taken: Number(probe?.taken ?? 0),
    duplicate: probe?.dup ?? "none",
    final: probe?.final === "yes",
    tokens: peerRows.flatMap((row) => row.match(TOKEN) ?? []),
    unescaped: peerRows.filter(
      (row) => !row.includes(String.raw`\u001b[31m`) || !row.includes(String.raw`\u202e`),
    ).length,
  };
});

const exitStatus = extract((state: State) => state.exitStatus);

const connectedShown = (): boolean => view.current?.status?.trim() === "Runtime status: connected";

function inbox(rows: ReadonlyArray<string>) {
  const probe = rows.map((row) => INBOX.exec(row)?.groups).find(Boolean);

  return {
    admitted: probe?.admitted ?? "",
    taken: probe?.taken ?? "",
    phase: probe?.phase ?? "",
    offline: rows.some((row) => row.includes("peers ✕ offline")),
    reconnected: rows.some((row) => row.trimStart().startsWith("✓ Reconnected")),
    connected: rows.some((row) => row.trim() === "Runtime status: connected"),
  };
}

type Inbox = ReturnType<typeof inbox>;
type GuideStep = {
  ready: (shown: Inbox) => boolean;
  action: ActionTemplate;
  applied: (state: State) => boolean;
};

const wait: ActionTemplate = { Wait: {} };

function text(value: string): ActionTemplate {
  return { TypeText: { Regexp: value } };
}

function input(value: string, ready: GuideStep["ready"] = () => true): GuideStep {
  return { ready, action: text(value), applied: (state) => settledRows(state).pressed === value };
}

const DIVIDER = /^─{10,}$/u;

function editorRows(state: State): ReadonlyArray<string> {
  const rows = settledRows(state).screen;
  const end = rows.findLastIndex((row) => DIVIDER.test(row));
  const start = rows.slice(0, end).findLastIndex((row) => DIVIDER.test(row));

  return rows.slice(start + 1, end);
}

function submit(command: string): GuideStep {
  return {
    ...input("\r"),
    applied: (state) =>
      settledRows(state).pressed === "\r" &&
      !editorRows(state).some((row) => row.trim() === command),
  };
}

const guide: ReadonlyArray<GuideStep> = [
  input("/peers status", (shown) => shown.phase === "ready"),
  submit("/peers status"),
  input("hold inbox", (shown) => shown.connected),
  input("\r"),
  {
    ready: (shown) => shown.admitted === BURST && shown.phase === "hold",
    action: { Resize: { columns: [100, 125], rows: [35, 45] } },
    applied: (state) => state.lastAction !== null && "Resize" in state.lastAction,
  },
  input("\u001B"),
  input("/peers reconnect", (shown) => shown.offline && shown.phase === "aborted"),
  submit("/peers reconnect"),
  input("take inbox", (shown) => shown.reconnected),
  input("\r"),
  input("/peers status", (shown) => shown.phase === "drained"),
  submit("/peers status"),
];

let step = 0;
let completed = false;
const burst = extract((state: State) => {
  const shown = inbox(settledRows(state).screen);

  if (guide[step]?.applied(state) === true) {
    step += 1;
  }

  completed ||= step === guide.length && shown.phase === "drained" && shown.connected;

  return { shown, step, completed };
});

export const burstKeys = actions(() => {
  const current = burst.current;
  const next = guide[current?.step ?? 0];

  return [
    next !== undefined && current !== undefined && next.ready(current.shown) ? next.action : wait,
  ];
}).when(() => settled.current && !burst.current?.completed);

export const waitForPi = actions(() => [wait]).when(() => !settled.current);

export const inputIsHandled: Formula = always(() =>
  eventually(() => settled.current).within(20, "seconds"),
);

export const burstDrainReached: Formula = eventually(() => burst.current?.completed).within(
  65,
  "seconds",
);

export const burstTakenInOrder: Formula = always(() => {
  const current = burst.current;

  return !current?.completed || current.shown.taken === current.shown.admitted;
});

export const peerKeys = weighted([
  [10, actions(() => [{ TypeText: { Regexp: String.raw`\x15/peers (status|reconnect)` } }])],
  [10, typeFromSet(CharSet.fromLiterals("\r"))],
  [2, typeFromSet(CharSet.fromLiterals("\u001B"))],
  [1, actions(() => [{ Resize: { columns: [80, 140], rows: [24, 50] } }])],
]).when(() => settled.current && burst.current?.completed);

export const piKeepsRunning: Formula = always(() => exitStatus.current === null);

export const statusConnected: Formula = always(
  () => (view.current?.status ?? null) === null || connectedShown(),
);

export const nonceStable: Formula = always(() => {
  const first = view.current?.nonce ?? null;

  return first === null ? true : always(() => [null, first].includes(view.current?.nonce ?? null));
});

export const peerMessageShown: Formula = eventually(
  () => (view.current?.tokens.length ?? 0) > 0,
).within(90, "seconds");

export const noDuplicateMessage: Formula = always(() => view.current?.duplicate === "none");

export const peerContentEscaped: Formula = always(() => (view.current?.unescaped ?? 0) === 0);

export const peerLeaveSurvived: Formula = eventually(
  () => (view.current?.final ?? false) && connectedShown(),
).within(100, "seconds");
