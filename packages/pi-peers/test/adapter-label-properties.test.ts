import assert from "node:assert/strict";
import { basename } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, oneOf, optional, sampledFrom, text } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import type { Hit } from "../../../test-support/hegel-reach.js";
import { reachRun } from "../../../test-support/hegel-reach.js";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings.js";
import { plainText, visibleText } from "../adapter/config.js";
import { Handles } from "../adapter/handles.js";
import { composeLabel } from "../adapter/label.js";
import { toolPresentation } from "../adapter/presentation.js";
import type { RenderContext, RenderPayload } from "../adapter/presentation.js";
import type { Connection, Reply } from "../adapter/transport.js";
import type { PeerRef } from "../protocol/schema.js";
import { inboxFixture, wireDelivery } from "./inbox-session-fixture.js";

const settings = propertySettings(200);

const hostileStrings = [
  "",
  "   ",
  "\n\r\n\r",
  "\u2028\u2029\u0085\uFEFF",
  "feat\u2028auth\u0085ok",
  "\uFEFFfix-peers",
  "a\u001b[31mb\u202ec\u009bd",
  "alpha",
  "feat-model-routing",
  "x".repeat(48),
  "x".repeat(49),
  "x".repeat(127),
  "x".repeat(128),
  "x".repeat(129),
  "é".repeat(64),
  "é".repeat(65),
  "界".repeat(43),
  "😀".repeat(33),
];

const labelPiece = oneOf(sampledFrom(hostileStrings), text({ maxSize: 32 }));

const composeReach = [
  "worktree overrides cwd",
  "cwd fallback",
  "configured fallback",
  "redundant configured omitted",
  "redundant configured kept as sole part",
  "parts dropped to fit 128",
  "primary truncated at 128",
  "duplicate part collapsed",
] as const;

type ComposeHit = Hit<(typeof composeReach)[number]>;

type ComposeView = {
  readonly worktree: string;
  readonly cwdName: string;
  readonly sessionName: string;
  readonly configured: string;
  readonly machine: string;
  readonly location: string;
};

function recordComposeLocation(view: ComposeView, hit: ComposeHit) {
  if (view.worktree.length > 0 && view.cwdName.length > 0 && view.worktree !== view.cwdName) {
    hit("worktree overrides cwd");
  }

  if (view.worktree.length === 0 && view.cwdName.length > 0) {
    hit("cwd fallback");
  }
}

function recordComposeFallback(view: ComposeView, hit: ComposeHit) {
  recordComposeLocation(view, hit);

  if (view.location.length > 0 || view.sessionName.length > 0 || view.configured.length === 0) {
    return;
  }

  hit("configured fallback");

  if (view.configured === view.machine) {
    hit("redundant configured kept as sole part");
  }
}

function recordComposeDedupe(view: ComposeView, hit: ComposeHit) {
  const redundantMachine =
    view.location.length > 0 &&
    view.configured === view.machine &&
    view.configured !== view.location &&
    view.configured !== view.sessionName;

  if (redundantMachine) {
    hit("redundant configured omitted");
  }

  if (view.location.length > 0 && view.sessionName === view.location) {
    hit("duplicate part collapsed");
  }
}

function assertComposeParts(view: ComposeView, branch: string | null, label: string) {
  const { location, sessionName, configured, machine } = view;
  const redundant = configured === machine && (location.length > 0 || sessionName.length > 0);
  const parts = [
    location,
    sessionName,
    redundant ? "" : configured,
    branch === null ? "" : `branch ${branch} at connect`,
  ].filter((part) => part.length > 0);
  const distinct = [...new Set(parts)];
  const expected = distinct
    .map((_part, index) => distinct.slice(0, index + 1).join(" · "))
    .findLast((candidate) => Buffer.byteLength(candidate) <= 128);

  if (expected !== undefined) {
    assert.equal(label, expected);
  } else if (distinct[0] === undefined) {
    assert.equal(label, "Pi");
  } else {
    assert(label.endsWith("…") && distinct[0].startsWith(label.slice(0, -1)));
  }
}

function recordComposeBounds(view: ComposeView, label: string, hit: ComposeHit) {
  if (view.location.length === 0) {
    return;
  }

  if (Buffer.byteLength(view.location) > 128) {
    assert(label.endsWith("…"), `oversized primary was not truncated with ellipsis: "${label}"`);
    hit("primary truncated at 128");

    return;
  }

  const droppedSession =
    view.sessionName.length > 0 &&
    view.sessionName !== view.location &&
    Buffer.byteLength(`${view.location} · ${view.sessionName}`) > 128;

  if (droppedSession) {
    assert.equal(label, view.location);
    hit("parts dropped to fit 128");
  }
}

function recordComposeReach(
  input: {
    worktree: string;
    cwdName: string;
    sessionName: string;
    configured: string;
    machineId: string;
    branch: string | null;
  },
  label: string,
  hit: ComposeHit,
) {
  const worktree = plainText(input.worktree);
  const cwdName = plainText(input.cwdName);
  const view: ComposeView = {
    worktree,
    cwdName,
    sessionName: plainText(input.sessionName),
    configured: plainText(input.configured),
    machine: plainText(input.machineId),
    location: worktree || cwdName,
  };

  recordComposeFallback(view, hit);
  assertComposeParts(view, input.branch, label);
  recordComposeDedupe(view, hit);
  recordComposeBounds(view, label, hit);
}

function assertComposeCase(tc: TestCase, hit: ComposeHit) {
  const configured = tc.draw(oneOf(sampledFrom(["alpha", "Pi", ""]), labelPiece), "configured");
  const worktree = tc.draw(optional(labelPiece), "worktree");
  const cwdBase = tc.draw(sampledFrom(["", "cwd-dir", "feat-model-routing", "alpha"]), "cwdBase");
  const sessionName = tc.draw(optional(labelPiece), "sessionName");
  const branch = tc.draw(optional(sampledFrom(["main", "feat/x", "b".repeat(40)])), "branch");
  const cwd = cwdBase === "" ? "/" : `/work/${cwdBase}`;
  const label = composeLabel({
    configured,
    machineId: "alpha",
    cwd,
    worktree: worktree ?? undefined,
    sessionName: sessionName ?? undefined,
    branch: branch ?? undefined,
  });

  tc.note(JSON.stringify({ configured, worktree, cwd, sessionName, branch, label }));
  assert(label.length > 0, "composed label is empty");
  assert(label.isWellFormed(), "composed label has unpaired surrogates");
  assert(Buffer.byteLength(label) <= 128, `label exceeded 128 bytes: ${Buffer.byteLength(label)}`);
  assert.equal(plainText(label), label, "composed label is not plain text");
  recordComposeReach(
    {
      worktree: worktree ?? "",
      cwdName: basename(cwd),
      sessionName: sessionName ?? "",
      configured,
      machineId: "alpha",
      branch,
    },
    label,
    hit,
  );
}

const cacheReach = [
  "eviction occurred",
  "recency refresh saved entry",
  "blank label ignored",
  "restart cleared handle label",
] as const;

type CacheHit = Hit<(typeof cacheReach)[number]>;

function cacheRuntime(sessionId: string, nonce: string): PeerRef {
  return { machineId: "beta", sessionId, runtimeNonce: nonce.repeat(32) };
}

function runtimeId(peer: PeerRef): string {
  return `${peer.machineId}:${peer.sessionId}:${peer.runtimeNonce}`;
}

type CacheModel = {
  readonly limit: number;
  readonly entries: Map<string, string>;
};

function rememberInModel(model: CacheModel, peer: PeerRef, raw: string, hit: CacheHit) {
  const clean = plainText(raw);

  if (clean.length === 0) {
    hit("blank label ignored");

    return;
  }

  const key = runtimeId(peer);
  const oldestBefore = model.entries.keys().next().value;
  const refreshedOldest = oldestBefore === key && model.entries.size === model.limit;
  model.entries.delete(key);
  model.entries.set(key, clean);

  if (refreshedOldest && model.limit > 1) {
    hit("recency refresh saved entry");
  }

  if (model.entries.size > model.limit) {
    const evicted = model.entries.keys().next().value;

    if (evicted !== undefined) {
      model.entries.delete(evicted);
      hit("eviction occurred");
    }
  }
}

const cachePeers: ReadonlyArray<PeerRef> = ["p1", "p2", "p3", "p4"].flatMap((sessionId) =>
  ["1", "2"].map((nonce) => cacheRuntime(sessionId, nonce)),
);

function assertCacheMatches(handles: Handles, model: CacheModel) {
  assert(model.entries.size <= model.limit);

  for (const peer of cachePeers) {
    assert.equal(handles.labelFor(peer), model.entries.get(runtimeId(peer)));
  }
}

function assertCacheTrace(tc: TestCase, hit: CacheHit) {
  const limit = tc.draw(sampledFrom([1, 2, 4]), "labelLimit");
  const steps = tc.draw(integers({ minValue: 4, maxValue: 20 }), "steps");
  const handles = new Handles(limit);
  const model: CacheModel = { limit, entries: new Map() };
  const handleBySession = new Map<string, string>();

  for (let step = 0; step < steps; step += 1) {
    const action = tc.draw(sampledFrom(["remember", "list", "restart"]), `action${step}`);
    const sessionId = tc.draw(sampledFrom(["p1", "p2", "p3", "p4"]), `session${step}`);

    if (action === "remember") {
      const nonce = tc.draw(sampledFrom(["1", "2"]), `nonce${step}`);
      const raw = tc.draw(
        sampledFrom(["", "   ", "\u001b[31m\n", "worktree-a", "worktree-b", "fix\u2028peers"]),
        `label${step}`,
      );
      const peer = cacheRuntime(sessionId, nonce);
      handles.rememberLabel(peer, raw);
      rememberInModel(model, peer, raw, hit);
    } else if (action === "list") {
      const nonce = tc.draw(sampledFrom(["1", "2"]), `listNonce${step}`);
      const peer = cacheRuntime(sessionId, nonce);
      const [listed] = handles.list([{ peer, scopeId: "team" }]);
      assert(listed);
      handleBySession.set(sessionId, listed.handle);
      assert.equal(handles.labelOf(listed.handle), model.entries.get(runtimeId(peer)));
    } else {
      const oldPeer = cacheRuntime(sessionId, "1");
      const newPeer = cacheRuntime(sessionId, "2");
      const [initial] = handles.list([{ peer: oldPeer, scopeId: "team" }]);
      assert(initial);
      const hadLabel = handles.labelOf(initial.handle) !== undefined;
      const [rebound] = handles.list([{ peer: newPeer, scopeId: "team" }]);
      assert(rebound);
      assert.equal(rebound.handle, initial.handle);
      assert.equal(handles.labelOf(rebound.handle), model.entries.get(runtimeId(newPeer)));

      if (hadLabel && handles.labelOf(rebound.handle) === undefined) {
        hit("restart cleared handle label");
      }
    }

    assertCacheMatches(handles, model);
  }
}

const sessionReach = [
  "take resolved via discover",
  "take hit cache without discover",
  "take offline skipped discover",
  "take survived discover throw",
  "take survived discover error",
  "take respected discover policy denial",
  "take preserved restarted flag",
  "send recorded toLabel",
  "wake notice included label",
] as const;

type SessionHit = Hit<(typeof sessionReach)[number]>;
type DiscoverMode = "ok" | "error" | "throw" | "omit";

type RosterPeer = {
  readonly peer: PeerRef;
  readonly scopeIds: ReadonlyArray<string>;
  readonly label: string;
};

type PeerFlowState = {
  connected: boolean;
  discoverMode: DiscoverMode;
  discoverCalls: number;
  roster: Array<RosterPeer>;
  nextMessage: number;
  pending: Array<{ id: string; from: PeerRef; scopeId: string }>;
  knownLabels: Map<string, string>;
  listedRuntime: Map<string, string>;
};

const peerPool = {
  localAllowed: { machineId: "local", sessionId: "peer-a", runtimeNonce: "1".repeat(32) },
  localRestarted: { machineId: "local", sessionId: "peer-a", runtimeNonce: "2".repeat(32) },
  localDenied: { machineId: "local", sessionId: "peer-denied", runtimeNonce: "3".repeat(32) },
  remoteAllowed: { machineId: "remote", sessionId: "peer-b", runtimeNonce: "4".repeat(32) },
} as const;

function createPeerFlowFixture(state: PeerFlowState) {
  const fx = inboxFixture([
    { machineId: "local", scopeId: "team", permissions: ["discover", "push"] },
    { machineId: "local", scopeId: "other", permissions: ["push"] },
  ]);

  const connection: Connection = {
    request: async (frame): Promise<Reply> => {
      if (frame.op === "discover") {
        state.discoverCalls += 1;

        if (state.discoverMode === "throw") {
          throw new Error("discover failed");
        }

        if (state.discoverMode === "error") {
          return {
            v: 2,
            op: "result",
            rid: frame.rid,
            forOp: "discover",
            outcome: { tag: "error", code: "unavailable" },
          };
        }

        const peers =
          state.discoverMode === "omit"
            ? []
            : state.roster.filter((entry) =>
                entry.scopeIds.some((scope) => frame.scopeIds.includes(scope)),
              );

        return {
          v: 2,
          op: "result",
          rid: frame.rid,
          forOp: "discover",
          outcome: { tag: "ok", value: { peers, watching: false } },
        };
      }

      assert.equal(frame.op, "send");

      return {
        v: 2,
        op: "result",
        rid: frame.rid,
        forOp: "send",
        outcome: {
          tag: "admitted",
          messageId: frame.message.id,
          correlation: "none",
          durable: false,
        },
      };
    },
    close: () => undefined,
    isOpen: () => true,
    pendingCount: () => 0,
  };

  return {
    fx,
    connect: () => {
      fx.register(["team", "other"], connection);
      state.connected = true;
    },
    disconnect: () => {
      fx.disconnect();
      state.connected = false;
    },
  };
}

function discoverPermits(peer: PeerRef, scopes: ReadonlyArray<string>): boolean {
  return peer.machineId !== "local" || scopes.includes("team");
}

function checkTakeDiscoverCount(
  state: PeerFlowState,
  beforeCalls: number,
  expectedBatch: ReadonlyArray<{ id: string; from: PeerRef; scopeId: string }>,
  hadUnknown: boolean,
  hit: SessionHit,
) {
  if (!state.connected) {
    assert.equal(state.discoverCalls, beforeCalls, "offline peers_take called discover");

    if (expectedBatch.length > 0 && hadUnknown) {
      hit("take offline skipped discover");
    }

    return;
  }

  if (expectedBatch.length === 0) {
    return;
  }

  if (!hadUnknown) {
    assert.equal(state.discoverCalls, beforeCalls, "cached peers_take called discover");
    hit("take hit cache without discover");

    return;
  }

  assert.equal(state.discoverCalls, beforeCalls + 1, "uncached online peers_take skipped discover");
  recordTakeLookupOutcome(state, expectedBatch, hit);
}

async function runTakeStep(
  fx: ReturnType<typeof inboxFixture>,
  state: PeerFlowState,
  hit: SessionHit,
) {
  const beforeCalls = state.discoverCalls;
  const expectedBatch = state.pending.splice(0, 4);
  const hadUnknown = expectedBatch.some((item) => !state.knownLabels.has(runtimeId(item.from)));
  const result = await fx.tool.run("peers_take", { limit: 4 });
  assert.equal(result.isError, undefined, "peers_take failed during label resolution");
  const { value } = result.details;
  assert.ok("messages" in value);
  assert.deepStrictEqual(
    value.messages.map((item) => item.messageId),
    expectedBatch.map((item) => item.id),
  );
  checkTakeDiscoverCount(state, beforeCalls, expectedBatch, hadUnknown, hit);

  for (const taken of value.messages) {
    const expectedLabel = state.knownLabels.get(runtimeId(taken.sender));
    assert.equal(taken.fromLabel, expectedLabel);

    if (expectedLabel !== undefined) {
      assert.equal(result.content[0]?.text.includes(`label: ${expectedLabel}`), true);
    }
  }
}

function recordTakeLookupOutcome(
  state: PeerFlowState,
  batch: ReadonlyArray<{ from: PeerRef; scopeId: string }>,
  hit: SessionHit,
) {
  if (state.discoverMode === "throw") {
    hit("take survived discover throw");

    return;
  }

  if (state.discoverMode === "error") {
    hit("take survived discover error");

    return;
  }

  if (state.discoverMode === "omit") {
    return;
  }

  const queriedScopes = new Set(
    batch.flatMap((item) => (state.knownLabels.has(runtimeId(item.from)) ? [] : [item.scopeId])),
  );

  for (const entry of state.roster) {
    if (!entry.scopeIds.some((scope) => queriedScopes.has(scope))) {
      continue;
    }

    if (discoverPermits(entry.peer, entry.scopeIds)) {
      const clean = plainText(entry.label);

      if (clean.length > 0) {
        state.knownLabels.set(runtimeId(entry.peer), clean);
        hit("take resolved via discover");
      }
    } else {
      hit("take respected discover policy denial");
    }
  }
}

async function runListStep(
  fx: ReturnType<typeof inboxFixture>,
  state: PeerFlowState,
  hit: SessionHit,
) {
  if (!state.connected || state.discoverMode !== "ok") {
    return;
  }

  const result = await fx.tool.run("peers_list", {});
  const { value } = result.details;
  assert.ok("peers" in value);

  for (const listed of value.peers) {
    const previousNonce = state.listedRuntime.get(
      `${listed.peer.machineId}:${listed.peer.sessionId}`,
    );
    const expectedRestart =
      previousNonce !== undefined && previousNonce !== listed.peer.runtimeNonce;

    if (expectedRestart) {
      assert.equal(listed.restarted, true, "peers_take consumed restarted flag before peers_list");
      hit("take preserved restarted flag");
    }

    state.listedRuntime.set(
      `${listed.peer.machineId}:${listed.peer.sessionId}`,
      listed.peer.runtimeNonce,
    );

    if (listed.label.length > 0) {
      state.knownLabels.set(runtimeId(listed.peer), listed.label);
    }
  }
}

async function runSendStep(
  fx: ReturnType<typeof inboxFixture>,
  state: PeerFlowState,
  peer: PeerRef,
  hit: SessionHit,
) {
  if (!state.connected) {
    return;
  }

  const handle = fx.session.handles.sender(peer, "team");
  const bound = fx.session.handles.resolve(handle);

  if (bound === undefined) {
    return;
  }

  const result = await fx.tool.run("peers_send", { to: handle, kind: "update", content: "ping" });
  const { value } = result.details;
  assert.ok("outcome" in value);
  const expected = state.knownLabels.get(runtimeId(bound.peer));
  assert.equal(value.toLabel, expected);

  if (expected !== undefined) {
    hit("send recorded toLabel");
  }
}

function runDeliverStep(
  fx: ReturnType<typeof inboxFixture>,
  state: PeerFlowState,
  from: PeerRef,
  scopeId: string,
  hit: SessionHit,
) {
  const index = state.nextMessage++;
  const delivery = { ...wireDelivery(index), from, scopeId };
  const outcome = fx.deliver(delivery);

  if (outcome.tag !== "admitted") {
    return;
  }

  state.pending.push({ id: delivery.message.id, from, scopeId });
  const settled = fx.session.beforeSettle({ entries: [], outcome: "completed" });
  const notice = settled?.entries.at(-1);
  const cached = state.knownLabels.get(runtimeId(from));

  if (
    cached !== undefined &&
    notice !== undefined &&
    "content" in notice &&
    typeof notice.content === "string" &&
    notice.content.includes(`(${cached})`)
  ) {
    hit("wake notice included label");
  }
}

async function runSessionStep(
  tc: TestCase,
  step: number,
  controls: ReturnType<typeof createPeerFlowFixture>,
  state: PeerFlowState,
  hit: SessionHit,
) {
  const action = tc.draw(
    sampledFrom(["deliver", "take", "list", "send", "restart", "toggleConn", "fault"]),
    `op${step}`,
  );

  if (action === "deliver") {
    const sender = tc.draw(
      sampledFrom(["localAllowed", "localDenied", "remoteAllowed"] as const),
      `sender${step}`,
    );
    runDeliverStep(
      controls.fx,
      state,
      peerPool[sender],
      sender === "localDenied" ? "other" : "team",
      hit,
    );

    return;
  }

  if (action === "take") {
    await runTakeStep(controls.fx, state, hit);

    return;
  }

  if (action === "list") {
    await runListStep(controls.fx, state, hit);

    return;
  }

  if (action === "send") {
    const target = tc.draw(
      sampledFrom([peerPool.localAllowed, peerPool.remoteAllowed]),
      `to${step}`,
    );
    await runSendStep(controls.fx, state, target, hit);

    return;
  }

  if (action === "restart") {
    state.roster = [
      { peer: peerPool.localRestarted, scopeIds: ["team"], label: "feat-restarted" },
      { peer: peerPool.localDenied, scopeIds: ["other"], label: "secret-other" },
      { peer: peerPool.remoteAllowed, scopeIds: ["team"], label: "fix-remote" },
    ];

    return;
  }

  if (action === "toggleConn") {
    if (state.connected) {
      controls.disconnect();
    } else {
      controls.connect();
    }

    return;
  }

  state.discoverMode = tc.draw(sampledFrom(["ok", "error", "throw", "omit"]), `mode${step}`);
}

async function runSessionSteps(
  tc: TestCase,
  step: number,
  total: number,
  controls: ReturnType<typeof createPeerFlowFixture>,
  state: PeerFlowState,
  hit: SessionHit,
): Promise<void> {
  if (step >= total) {
    return;
  }

  await runSessionStep(tc, step, controls, state, hit);

  return runSessionSteps(tc, step + 1, total, controls, state, hit);
}

async function assertSessionFlow(tc: TestCase, hit: SessionHit) {
  const state: PeerFlowState = {
    connected: false,
    discoverMode: "ok",
    discoverCalls: 0,
    roster: [
      { peer: peerPool.localAllowed, scopeIds: ["team"], label: "feat-alpha" },
      { peer: peerPool.localDenied, scopeIds: ["other"], label: "secret-other" },
      { peer: peerPool.remoteAllowed, scopeIds: ["team"], label: "fix-remote" },
    ],
    nextMessage: 1,
    pending: [],
    knownLabels: new Map(),
    listedRuntime: new Map(),
  };

  const controls = createPeerFlowFixture(state);
  controls.connect();

  try {
    const steps = tc.draw(integers({ minValue: 5, maxValue: 18 }), "steps");
    await runSessionSteps(tc, 0, steps, controls, state, hit);
  } finally {
    controls.fx.session.close();
  }
}

const presentationReach = [
  "live send no duplicate",
  "replayed send shows toLabel",
  "blank label omitted",
  "warning prefix preserved with toLabel",
  "take shows fromLabel",
  "narrow width clamped",
] as const;

type PresentationHit = Hit<(typeof presentationReach)[number]>;

const theme = { fg: (_token: string, value: string) => value };
const ESC = String.fromCodePoint(27);
const SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "gu");

function stripStyle(value: string): string {
  return value.replaceAll(SGR, "");
}

function assertRenderedSafe(lines: ReadonlyArray<string>, width: number) {
  for (const line of lines) {
    assert(visibleWidth(line) <= width, `line exceeded width ${width}: ${visibleWidth(line)}`);
    assert(!stripStyle(line).includes(ESC), "unescaped ESC survived rendering");
    assert(!line.includes("\u009b"), "unescaped CSI survived rendering");
  }
}

function renderOutcome(outcomeTag: "admitted" | "not_admitted" | "unknown") {
  if (outcomeTag === "admitted") {
    return { tag: "admitted" };
  }

  return outcomeTag === "not_admitted"
    ? { tag: "not_admitted", code: "forbidden" }
    : { tag: "unknown", code: "unavailable" };
}

function assertReplayedPrefix(
  resultText: string,
  outcomeTag: "admitted" | "not_admitted" | "unknown",
  hit: PresentationHit,
) {
  if (outcomeTag === "unknown") {
    assert(resultText.includes("UNKNOWN"), `unknown prefix lost: ${resultText}`);
    hit("warning prefix preserved with toLabel");
  }

  if (outcomeTag === "not_admitted") {
    assert(resultText.includes("Not added"), `not_admitted prefix lost: ${resultText}`);
    hit("warning prefix preserved with toLabel");
  }
}

function assertWidePresentation(
  rendered: { callText: string; resultText: string; takeText: string },
  options: {
    trimmed: string;
    live: boolean;
    outcomeTag: "admitted" | "not_admitted" | "unknown";
  },
  hit: PresentationHit,
) {
  assert(rendered.callText.includes("s-4f2a"), `handle lost in send call: ${rendered.callText}`);
  assert(rendered.takeText.includes("s-91c0"), `handle lost in take result: ${rendered.takeText}`);

  if (options.trimmed.length === 0) {
    assert(
      rendered.callText.includes("→ s-4f2a"),
      `blank label altered handle in send call: ${rendered.callText}`,
    );
    assert(
      rendered.takeText.includes("← s-91c0"),
      `blank label altered handle in take result: ${rendered.takeText}`,
    );
    hit("blank label omitted");

    return;
  }

  assert(
    rendered.takeText.includes("(s-91c0)"),
    `take result omitted labeled handle: ${rendered.takeText}`,
  );
  hit("take shows fromLabel");

  if (options.live) {
    assert(
      !rendered.resultText.includes("(s-4f2a)"),
      `live send duplicated label: ${rendered.resultText}`,
    );
    hit("live send no duplicate");

    return;
  }

  assert(
    rendered.resultText.includes("(s-4f2a)"),
    `replayed send omitted toLabel: ${rendered.resultText}`,
  );
  hit("replayed send shows toLabel");
  assertReplayedPrefix(rendered.resultText, options.outcomeTag, hit);
}

function assertPresentationCase(tc: TestCase, hit: PresentationHit) {
  const label = tc.draw(labelPiece, "label");
  const live = tc.draw(booleans(), "liveLookup");

  const width = tc.draw(
    oneOf(sampledFrom([1, 8, 24, 100]), integers({ minValue: 1, maxValue: 100 })),
    "width",
  );

  const outcomeTag = tc.draw(
    sampledFrom(["admitted", "not_admitted", "unknown"] as const),
    "outcome",
  );
  const outcome = renderOutcome(outcomeTag);
  const args = { to: "s-4f2a", kind: "request", content: "Check status" };

  const context: RenderContext = {
    args,
    expanded: false,
    isError: false,
    keyHint: (_key: string, description: string) => `ctrl+o ${description}`,
  };

  const liveMap = new Map(live ? [["s-4f2a", label]] : []);
  const sendRenderer = toolPresentation("peers_send", (handle) => liveMap.get(handle));
  const callLines = sendRenderer.renderCall(args, theme, context).render(width);

  const payload: RenderPayload = {
    content: [],
    details: { value: { to: "s-4f2a", toLabel: label, outcome } },
  };

  const resultLines = sendRenderer
    .renderResult(payload, { expanded: false, isPartial: false }, theme, context)
    .render(width);

  const takeLines = toolPresentation("peers_take")
    .renderResult(
      {
        content: [],
        details: {
          value: {
            messages: [{ from: "s-91c0", fromLabel: label, kind: "reply", content: "Done" }],
          },
        },
      },
      { expanded: false, isPartial: false },
      theme,
      context,
    )
    .render(width);

  assertRenderedSafe(callLines, width);
  assertRenderedSafe(resultLines, width);
  assertRenderedSafe(takeLines, width);

  if (width <= 8) {
    hit("narrow width clamped");
  }

  if (width >= 100) {
    assertWidePresentation(
      {
        callText: callLines.join("\n").replaceAll(/\s+/gu, " "),
        resultText: resultLines.join("\n").replaceAll(/\s+/gu, " "),
        takeText: takeLines.join("\n").replaceAll(/\s+/gu, " "),
      },
      {
        trimmed: visibleText(label).replaceAll(/\s+/gu, " ").trim(),
        live,
        outcomeTag,
      },
      hit,
    );
  }
}

describe("Hegel worktree label properties", () => {
  test(
    "composeLabel obeys worktree-first priority, deduplication, and 128-byte plain-text bounds",
    { timeout: propertyTimeout(30_000) },
    async () =>
      reachRun(settings, composeReach, (tc, hit) => {
        assertComposeCase(tc, hit);
      }),
  );

  test(
    "Handles label cache follows exact LRU bounds and isolates restarted runtimes",
    { timeout: propertyTimeout(30_000) },
    async () =>
      reachRun(settings, cacheReach, (tc, hit) => {
        assertCacheTrace(tc, hit);
      }),
  );

  test(
    "peers_take, peers_send, peers_list and wake notices keep exact label attribution under faults and restarts",
    { timeout: propertyTimeout(60_000) },
    async () => reachRun(settings, sessionReach, async (tc, hit) => assertSessionFlow(tc, hit)),
  );

  test(
    "TUI send and take label summaries stay inert, cell-bounded, handle-preserving, and non-duplicating",
    { timeout: propertyTimeout(30_000) },
    async () =>
      reachRun(settings, presentationReach, (tc, hit) => {
        assertPresentationCase(tc, hit);
      }),
  );
});
