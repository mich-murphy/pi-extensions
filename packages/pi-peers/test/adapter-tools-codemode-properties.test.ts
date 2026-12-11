import assert from "node:assert/strict";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, oneOf, sampledFrom, text } from "@hegeldev/hegel/generators";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { plainText, visibleText } from "../adapter/config.js";
import { registerTools } from "../adapter/tools.js";
import type { PeerTool, PeerToolLoadout, ToolResult, ToolSession } from "../adapter/tools.js";
import { ConnectionFailureError } from "../adapter/transport.js";
import { samePeer } from "../protocol/identity.js";
import type { PeerRef } from "../protocol/schema.js";
import { toolSession } from "./tool-session-fixture.js";

const NOT_SCRIPTABLE = "Not callable from codemode scripts; call it directly.";
const NO_OTHERS_LINE = "No other sessions are listed.";

const LOADOUT_REACH = ["codemode declared", "codemode absent", "codemode among many"] as const;
const STRUCTURED_REACH = ["empty", "many peers", "error outcome", "link down"] as const;

const KNOWN_TOOLS = [
  "codemode",
  "peers_list",
  "peers_send",
  "peers_take",
  "bash",
  "read",
  "write",
  "edit",
  "CODEMODE",
  "codemode2",
  "codemode ",
  "my_codemode",
  "",
] as const;

const MACHINES = ["alpha", "beta", "gamma", "delta"] as const;
const SCOPES = ["team", "other", "ops"] as const;
const SESSION_IDS = ["me", "worker-1", "worker-2", "worker-3", "reviewer"] as const;

const LABELS = [
  "",
  "   ",
  "pi",
  "Build agent",
  "café · 日本語 · 🚀",
  "İstanbul Ǆ ﬁ ①",
  "line1\nline2\tcontrol\u0007bell",
  "bidi\u202ereversed\u2066isolated\u2069",
  "a".repeat(120),
  `${"🚀".repeat(50)} tail`,
] as const;

const DISCOVER_ERROR_CODES = ["forbidden", "unavailable"] as const;
const OVERLOADED_RESOURCES = [
  "registrations",
  "inbox",
  "receipts",
  "relations",
  "operations",
  "buffers",
  "watch",
] as const;
const THROWN_CODES = ["unavailable", "protocol_error", "cancelled", "overloaded"] as const;

type RegisteredTool = Pick<
  PeerTool,
  "name" | "description" | "exposure" | "namespace" | "outputSchema" | "prepareLoadout" | "execute"
>;
type DiscoverReply = Awaited<ReturnType<ToolSession["client"]["discover"]>>;
type PeerDescriptor = {
  peer: PeerRef;
  label: string;
  scopeIds: Array<string>;
};

const toolNameGen = oneOf(sampledFrom(KNOWN_TOOLS), text({ maxSize: 20 }));

function collectTools(getSession: () => ToolSession | undefined = () => undefined) {
  const registered: Array<RegisteredTool> = [];

  registerTools(
    {
      registerTool: (tool) => {
        registered.push(tool);
      },
    },
    getSession,
  );

  return registered;
}

function requireRegistered(tools: ReadonlyArray<RegisteredTool>, name: string): RegisteredTool {
  const found = tools.find((tool) => tool.name === name);

  if (found === undefined) {
    throw new Error(`Expected ${name} to be registered`);
  }

  return found;
}

function requireSchema(tool: RegisteredTool): TSchema {
  if (tool.outputSchema === undefined) {
    throw new Error(`Expected ${tool.name} to declare outputSchema`);
  }

  return tool.outputSchema;
}

function applyDescriptions(
  base: ReadonlyMap<string, string>,
  changes: ReturnType<NonNullable<PeerTool["prepareLoadout"]>>,
): Map<string, string> {
  const next = new Map(base);

  if (changes?.descriptions !== undefined) {
    for (const [toolName, description] of Object.entries(changes.descriptions)) {
      next.set(toolName, description);
    }
  }

  return next;
}

function buildLoadout(
  names: ReadonlyArray<string>,
  descriptions: ReadonlyMap<string, string>,
): PeerToolLoadout {
  return {
    declared: names.map((name) => ({
      name,
      description: descriptions.get(name) ?? `desc:${name}`,
    })),
  };
}

function checkDirectOnlyTool(
  tool: RegisteredTool,
  names: ReadonlyArray<string>,
  hasCodemode: boolean,
): void {
  const prepare = tool.prepareLoadout;
  assert.ok(prepare !== undefined, `${tool.name} must define prepareLoadout`);

  const baseDescriptions = new Map<string, string>([[tool.name, tool.description]]);

  for (const name of names) {
    if (!baseDescriptions.has(name)) {
      baseDescriptions.set(name, `desc:${name}`);
    }
  }

  const initialLoadout = buildLoadout(names, baseDescriptions);
  const firstChanges = prepare(initialLoadout);

  if (hasCodemode) {
    assert.deepEqual(firstChanges, {
      descriptions: { [tool.name]: `${tool.description} ${NOT_SCRIPTABLE}` },
    });
  } else {
    assert.equal(firstChanges, undefined);
  }

  const afterFirst = applyDescriptions(baseDescriptions, firstChanges);

  for (const [otherName, originalDescription] of baseDescriptions) {
    if (otherName !== tool.name) {
      assert.equal(afterFirst.get(otherName), originalDescription);
    }
  }

  const secondLoadout = buildLoadout(names, afterFirst);
  const secondChanges = prepare(secondLoadout);
  assert.deepEqual(secondChanges, firstChanges);

  const afterSecond = applyDescriptions(afterFirst, secondChanges);
  assert.deepEqual(afterSecond, afterFirst);
}

function nonceOf(index: number): string {
  return index.toString(16).padStart(32, "0");
}

function drawPeers(tc: TestCase, selfPeer: PeerRef): Array<PeerDescriptor> {
  const count = tc.draw(integers({ minValue: 0, maxValue: 8 }), "peer count");
  const includeSelf = tc.draw(booleans(), "include self");
  const peers: Array<PeerDescriptor> = [];

  if (includeSelf) {
    const selfLabel = tc.draw(oneOf(sampledFrom(LABELS), text({ maxSize: 40 })), "self label");
    const selfScopes = tc.draw(
      arrays(sampledFrom(SCOPES), { minSize: 1, maxSize: 3, unique: true }),
      "self scopes",
    );
    peers.push({ peer: selfPeer, label: selfLabel, scopeIds: selfScopes });
  }

  for (let index = 0; index < count; index += 1) {
    const machineId = tc.draw(sampledFrom(MACHINES), `machine-${index}`);
    const sessionId = tc.draw(sampledFrom(SESSION_IDS), `session-${index}`);
    const label = tc.draw(oneOf(sampledFrom(LABELS), text({ maxSize: 40 })), `label-${index}`);
    const scopeIds = tc.draw(
      arrays(sampledFrom(SCOPES), { minSize: 1, maxSize: 3, unique: true }),
      `scopes-${index}`,
    );
    peers.push({
      peer: { machineId, sessionId, runtimeNonce: nonceOf(index + 1) },
      label,
      scopeIds,
    });
  }

  return peers;
}

type Scenario = {
  getSession: () => ToolSession | undefined;
  args: Readonly<Record<string, string | number | undefined>>;
  downMachines: ReadonlySet<string>;
  expectedSelfCount: number;
};

const EMPTY_DOWN: ReadonlySet<string> = new Set();

function errorScenario(
  getSession: () => ToolSession | undefined,
  args: Scenario["args"] = {},
): Scenario {
  return { getSession, args, downMachines: EMPTY_DOWN, expectedSelfCount: 0 };
}

function errorReplySession(outcome: Extract<DiscoverReply, { forOp: "discover" }>["outcome"]) {
  return toolSession({
    discover: async () =>
      ({
        v: 2,
        op: "result",
        rid: "0".repeat(32),
        forOp: "discover",
        outcome,
      }) satisfies DiscoverReply,
  });
}

const ERROR_SCENARIOS: ReadonlyArray<(tc: TestCase) => Scenario> = [
  () => errorScenario(() => undefined),
  () => errorScenario(() => toolSession(), { scope: "bad scope!" }),
  () => errorScenario(() => toolSession(), { scope: "other" }),
  () => errorScenario(() => toolSession({ effectiveScopes: () => new Set() })),
  (tc) => {
    const code = tc.draw(sampledFrom(DISCOVER_ERROR_CODES), "discover error code");

    return errorScenario(() => errorReplySession({ tag: "error", code }));
  },
  (tc) => {
    const resource = tc.draw(sampledFrom(OVERLOADED_RESOURCES), "overloaded resource");

    return errorScenario(() => errorReplySession({ tag: "error", code: "overloaded", resource }));
  },
  (tc) => {
    const code = tc.draw(sampledFrom(THROWN_CODES), "discover throw code");
    const session = toolSession({
      discover: async () => {
        throw new ConnectionFailureError(code, false);
      },
    });

    return errorScenario(() => session);
  },
  (tc) => {
    const code = tc.draw(sampledFrom(THROWN_CODES), "recover throw code");
    const session = toolSession({
      recoverForTool: async () => {
        throw new ConnectionFailureError(code, false);
      },
    });

    return errorScenario(() => session);
  },
  () => {
    const session = toolSession({
      recoverForTool: async () => {
        throw new Error("socket closed");
      },
    });

    return errorScenario(() => session);
  },
  () => {
    const session = toolSession({
      discover: async () =>
        ({
          v: 2,
          op: "result",
          rid: "0".repeat(32),
          forOp: "ping",
          outcome: { tag: "ok", value: {} },
        }) satisfies DiscoverReply,
    });

    return errorScenario(() => session);
  },
];

function drawErrorScenario(tc: TestCase): Scenario {
  const index = tc.draw(integers({ minValue: 0, maxValue: ERROR_SCENARIOS.length - 1 }), "error");
  const build = ERROR_SCENARIOS[index];

  if (build === undefined) {
    throw new Error(`Invalid error scenario index: ${index}`);
  }

  return build(tc);
}

function drawOkScenario(tc: TestCase): Scenario {
  const base = toolSession();
  const peers = drawPeers(tc, base.peer);
  const downList = tc.draw(arrays(sampledFrom(MACHINES), { unique: true }), "down machines");
  const downMachines = new Set<string>(downList);
  const explicitScope = tc.draw(booleans(), "explicit scope");
  const expectedSelfCount = peers.filter((entry) => samePeer(entry.peer, base.peer)).length;

  const session = toolSession({
    linkDown: (machineId) => downMachines.has(machineId),
    discover: async () =>
      ({
        v: 2,
        op: "result",
        rid: "0".repeat(32),
        forOp: "discover",
        outcome: { tag: "ok", value: { peers, watching: false } },
      }) satisfies DiscoverReply,
  });

  return {
    getSession: () => session,
    args: explicitScope ? { scope: "team" } : {},
    downMachines,
    expectedSelfCount,
  };
}

function parseHeadMarkers(line: string, handle: string, machine: string): ReadonlyArray<string> {
  const parts = line.split(" · ");
  assert.ok(parts.length >= 3, `Malformed peer line: ${line}`);
  const head = parts[0] ?? "";
  assert.equal(parts[1], machine, `Machine mismatch in line: ${line}`);

  if (head === handle) {
    return [];
  }

  const prefix = `${handle} (`;
  assert.ok(head.startsWith(prefix) && head.endsWith(")"), `Unexpected head format: ${head}`);

  return head.slice(prefix.length, -1).split("; ");
}

function verifySuccessResult(
  result: ToolResult,
  structured: Extract<NonNullable<ToolResult["structuredContent"]>, { ok: true }>,
  scenario: Scenario,
): void {
  assert.notEqual(result.isError, true);

  const handles = structured.peers.map((peer) => peer.handle);
  assert.equal(new Set(handles).size, handles.length, `Duplicate handles: ${handles.join(", ")}`);

  for (const peer of structured.peers) {
    assert.ok(peer.handle.length > 0);
    assert.equal(peer.label, plainText(peer.label));
  }

  const selfEntries = structured.peers.filter((peer) => peer.self);
  assert.equal(selfEntries.length, scenario.expectedSelfCount);

  const textOutput = result.content[0]?.text ?? "";
  const lines = textOutput.split("\n");
  const hasOthers = structured.peers.some((peer) => !peer.self);

  if (hasOthers) {
    assert.equal(lines.length, structured.peers.length);
  } else {
    assert.equal(lines.length, structured.peers.length + 1);
    assert.equal(lines.at(-1), NO_OTHERS_LINE);
  }

  for (const [index, peer] of structured.peers.entries()) {
    const line = lines[index] ?? "";
    const markers = parseHeadMarkers(line, peer.handle, peer.machine);
    assert.equal(markers.includes("you"), peer.self);
    assert.equal(
      markers.includes("link down"),
      !peer.self && scenario.downMachines.has(peer.machine),
    );
  }
}

type LoadoutLabel = (typeof LOADOUT_REACH)[number];
type StructuredLabel = (typeof STRUCTURED_REACH)[number];

function runLoadoutCase(
  sendTool: RegisteredTool,
  takeTool: RegisteredTool,
  tc: TestCase,
  hit: Hit<LoadoutLabel>,
): void {
  const names = tc.draw(arrays(toolNameGen, { maxSize: 12 }), "declared tools");
  const hasCodemode = names.includes("codemode");

  if (hasCodemode) {
    hit("codemode declared");

    if (names.some((name) => name !== "codemode")) {
      hit("codemode among many");
    }
  } else {
    hit("codemode absent");
  }

  checkDirectOnlyTool(sendTool, names, hasCodemode);
  checkDirectOnlyTool(takeTool, names, hasCodemode);
}

async function runStructuredCase(tc: TestCase, hit: Hit<StructuredLabel>): Promise<void> {
  const isErrorCase = tc.draw(integers({ minValue: 0, maxValue: 3 }), "error roll") === 0;
  const scenario = isErrorCase ? drawErrorScenario(tc) : drawOkScenario(tc);

  const tools = collectTools(scenario.getSession);
  const listTool = requireRegistered(tools, "peers_list");
  const schema = requireSchema(listTool);

  const result = await listTool.execute("prop", scenario.args, undefined);
  const structured = result.structuredContent;

  assert.ok(structured !== undefined, "peers_list must always return structuredContent");
  assert.equal(Value.Check(schema, structured), true, JSON.stringify(structured));

  if (!structured.ok) {
    assert.equal(result.isError, true);
    assert.ok(structured.code.length > 0);
    assert.ok(structured.note.length > 0);
    assert.equal(result.content[0]?.text, visibleText(structured.note));
    hit("error outcome");

    return;
  }

  verifySuccessResult(result, structured, scenario);

  if (structured.peers.length === 0) {
    hit("empty");
  }

  if (structured.peers.length >= 3) {
    hit("many peers");
  }

  if (structured.peers.some((peer) => !peer.self && scenario.downMachines.has(peer.machine))) {
    hit("link down");
  }
}

describe("pi-peers codemode and structured output properties", () => {
  test("registration invariants hold for namespace, exposure, prepareLoadout and outputSchema", () => {
    const tools = collectTools();
    expect(tools.map((tool) => tool.name)).toStrictEqual([
      "peers_list",
      "peers_send",
      "peers_take",
    ]);

    const listTool = requireRegistered(tools, "peers_list");
    const sendTool = requireRegistered(tools, "peers_send");
    const takeTool = requireRegistered(tools, "peers_take");

    expect(listTool.namespace).toStrictEqual({
      name: "peers",
      description: "Discover and message other live Pi sessions.",
    });
    expect(Object.is(listTool.namespace, sendTool.namespace)).toBe(true);
    expect(Object.is(sendTool.namespace, takeTool.namespace)).toBe(true);

    expect(listTool.exposure).toBeUndefined();
    expect(listTool.prepareLoadout).toBeUndefined();
    expect(listTool.outputSchema).toBeDefined();

    expect(sendTool.exposure).toBe("model-only");
    expect(takeTool.exposure).toBe("model-only");
    expect(typeof sendTool.prepareLoadout).toBe("function");
    expect(typeof takeTool.prepareLoadout).toBe("function");
  });

  test(
    "prepareLoadout appends the not-scriptable note iff codemode is declared, preserves other tools, and is idempotent",
    async () => {
      const tools = collectTools();
      const sendTool = requireRegistered(tools, "peers_send");
      const takeTool = requireRegistered(tools, "peers_take");

      const hits = await reachRun(propertySettings(), LOADOUT_REACH, (tc, hit) => {
        runLoadoutCase(sendTool, takeTool, tc, hit);
      });

      expect(hits.size).toBe(LOADOUT_REACH.length);
    },
    propertyTimeout(30_000),
  );

  test(
    "peers_list structuredContent validates against outputSchema, matches error state, has unique handles, and agrees with text on self and link-down",
    async () => {
      const hits = await reachRun(propertySettings(), STRUCTURED_REACH, async (tc, hit) => {
        await runStructuredCase(tc, hit);
      });

      expect(hits.size).toBe(STRUCTURED_REACH.length);
    },
    propertyTimeout(30_000),
  );
});
