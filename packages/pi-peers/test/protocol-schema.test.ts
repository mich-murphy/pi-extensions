import { describe, expect, test } from "vitest";
import { ProtocolError } from "../protocol/json.js";
import { decodeFrame, encodeFrame, validateFrame } from "../protocol/wire.js";
import type { BoundaryRole } from "../protocol/wire.js";
import {
  frameBytes,
  message,
  peer,
  remotePeer,
  sendFrame,
  wireDelivery,
} from "./support/frames.js";

const head = { v: 2, rid: "1".repeat(32) } as const;
const from = peer();
const to = remotePeer();
const descriptor = { peer: to, label: "Beta", scopeIds: ["team"] };
const roles = ["local-client", "remote-link", "gateway-forward", "adapter-delivery"] as const;
const local = ["local-client"] as const;
const remote = ["remote-link"] as const;
const shared = ["local-client", "remote-link"] as const;
const forwarded = ["remote-link", "gateway-forward"] as const;
const retired = [...forwarded, "adapter-delivery"] as const;
const adapter = ["adapter-delivery"] as const;
const register = {
  ...head,
  op: "register",
  sessionId: "a",
  runtimeNonce: from.runtimeNonce,
  label: "A",
  scopeIds: ["team"],
};
const discover = { ...head, op: "discover", scopeIds: ["team"], watch: true };
const send = sendFrame({ message: message({ content: '\u0000\u007f\uFEFFé😀\u{10ffff} "\\/' }) });
const workRequest = { kind: "request", origin: from, requestId: head.rid };
const workPublication = { kind: "publication", publisher: to, key: "Item_0-1" };
const retiredRequests = [
  { op: "state.get", key: "Item_0-1", expectedRevision: Number.MAX_SAFE_INTEGER },
  { op: "state.list" },
  { op: "interest.add", work: workRequest },
  { op: "interest.remove", work: workPublication },
].map((operation) => ({ ...head, ...operation, scopeId: "team", publisher: to }));

const requests = [
  { label: "register", value: register, allowed: local },
  { label: "close", value: { ...head, op: "close" }, allowed: local },
  {
    label: "restart",
    value: { ...head, op: "gateway.restart", expectedMachineId: "alpha" },
    allowed: local,
  },
  { label: "ping", value: { ...head, op: "ping" }, allowed: remote },
  { label: "discover", value: discover, allowed: shared },
  { label: "unwatch", value: { ...head, op: "unwatch", watchRid: head.rid }, allowed: shared },
  { label: "send without sender", value: send, allowed: local },
  { label: "send with sender", value: { ...send, from }, allowed: forwarded },
  { label: "deliver", value: wireDelivery(1, { message: send.message }), allowed: adapter },
  ...retiredRequests.flatMap((value) => [
    { label: `${value.op} without sender`, value, allowed: local },
    { label: `${value.op} with sender`, value: { ...value, from }, allowed: retired },
  ]),
];

type Json = Parameters<typeof validateFrame>[0];

function expectValid(value: Json, role: BoundaryRole = "local-client") {
  expect(validateFrame(value, role)).toStrictEqual(value);
  expect(decodeFrame(encodeFrame(value, role), role)).toStrictEqual(value);
}

function expectInvalid(value: Json, role: BoundaryRole = "local-client") {
  expect(() => validateFrame(value, role)).toThrow(ProtocolError);
  expect(() => decodeFrame(frameBytes(JSON.stringify(value)), role)).toThrow(ProtocolError);
}

function scopes(count: number) {
  return Array.from({ length: count }, (_, index) => `S_${index}-`.padEnd(64, "a"));
}

function reply(forOp: string, outcome: Json) {
  return { ...head, op: "result", forOp, outcome };
}

const negatives = [
  "forbidden",
  "unavailable",
  "no_route",
  "id_conflict",
  "invalid_correlation",
  "delivery_too_large",
  "expired",
];
const resources = [
  "registrations",
  "inbox",
  "receipts",
  "relations",
  "operations",
  "buffers",
  "watch",
];
const linkState = {
  ...head,
  op: "link.state",
  machineId: "beta",
  state: "probing",
  since: Number.MAX_SAFE_INTEGER,
};
const compactId = { messageId: head.rid };

describe("strict wire frame schemas", () => {
  test.each(requests)(
    "binds $label to its allowed roles and round-trips the whole request",
    ({ value, allowed }) => {
      for (const role of allowed) {
        expectValid(value, role);
      }
      const permitted = new Set<BoundaryRole>(allowed);
      for (const role of roles.filter((name) => !permitted.has(name))) {
        expectInvalid(value, role);
      }
    },
  );

  test.each([
    { frame: discover, role: "local-client", required: ["watch", "scopeIds"] },
    {
      frame: { ...head, op: "unwatch", watchRid: head.rid },
      role: "remote-link",
      required: ["watchRid"],
    },
    { frame: send, role: "local-client", required: ["to", "scopeId", "budgetMs", "message"] },
    { frame: wireDelivery(), role: "adapter-delivery", required: ["from", "to"] },
  ] as const)(
    "requires the operation-specific fields on $frame.op",
    ({ frame, role, required }) => {
      expectValid(frame, role);
      for (const key of required) {
        expectInvalid(
          Object.fromEntries(Object.entries(frame).filter(([field]) => field !== key)),
          role,
        );
      }
    },
  );

  test("accepts the full scope and snapshot counts but rejects one more", () => {
    expectValid({ ...register, scopeIds: scopes(4) });
    expectInvalid({ ...register, scopeIds: scopes(5) });
    expectValid({ ...discover, scopeIds: scopes(64) });
    expectInvalid({ ...discover, scopeIds: scopes(65) });
    expectValid(
      reply("discover", {
        tag: "ok",
        value: { peers: Array.from({ length: 60 }, () => descriptor), watching: true },
      }),
    );
    expectInvalid(
      reply("discover", {
        tag: "ok",
        value: { peers: Array.from({ length: 61 }, () => descriptor), watching: true },
      }),
    );
    expectValid(
      reply("discover", {
        tag: "ok",
        value: { peers: [{ ...descriptor, scopeIds: scopes(4) }], watching: false },
      }),
    );
    expectInvalid(
      reply("discover", {
        tag: "ok",
        value: { peers: [{ ...descriptor, scopeIds: scopes(5) }], watching: false },
      }),
    );
  });

  test.each([
    ["send", send, "local-client"],
    ["deliver", wireDelivery(), "adapter-delivery"],
  ] as const)(
    "bounds the %s budget to whole milliseconds from zero through sixty thousand",
    (_op, frame, role) => {
      expectValid({ ...frame, budgetMs: 0 }, role);
      expectValid({ ...frame, budgetMs: 60_000 }, role);
      expectInvalid({ ...frame, budgetMs: 60_001 }, role);
      expectInvalid({ ...frame, budgetMs: -1 }, role);
      expectInvalid({ ...frame, budgetMs: 1.5 }, role);
    },
  );

  test("checks full identifier spellings and byte-sized register and resource strings", () => {
    expectValid({ ...register, sessionId: "é".repeat(128), label: "é".repeat(64) });
    for (const patch of [
      { sessionId: "" },
      { label: "" },
      { label: "A\u007f" },
      { label: "A\u0080" },
      { sessionId: "a\u009f" },
      { runtimeNonce: "A".repeat(32) },
      { rid: "0".repeat(31) },
    ]) {
      expectInvalid({ ...register, ...patch });
    }
    expectValid({
      ...send,
      to: { ...to, machineId: `a${"-0".repeat(15)}-` },
      scopeId: "k".repeat(64),
    });
    expectInvalid({ ...send, to: { ...to, machineId: `a${"x".repeat(32)}` } });
    expectInvalid({ ...send, to: { ...to, machineId: "0beta" } });
    expectInvalid({ ...send, scopeId: "k".repeat(65) });
    expectInvalid({ ...send, message: { ...send.message, id: "g".repeat(32) } });
    const resource = (locator: string) => ({
      ...send,
      message: { ...send.message, refs: [{ kind: "resource", machineId: "beta", locator }] },
    });
    expectValid(resource("é".repeat(512)));
    for (const locator of ["", "x\u0000", "x\u007f", "x\u009f", `${"é".repeat(512)}x`]) {
      expectInvalid(resource(locator));
    }
  });

  test("preserves supported formats and eight mixed references but rejects foreign formats and excess references", () => {
    const refs = [
      ...Array.from({ length: 7 }, (_, revision) => ({
        kind: "publication",
        publisher: to,
        key: "K_1",
        revision,
      })),
      { kind: "resource", machineId: "beta", locator: "x" },
    ];
    for (const format of ["text", "markdown", "git-diff", "git-format-patch"]) {
      expectValid({ ...send, message: { ...send.message, format, refs } });
    }
    expectInvalid({ ...send, message: { ...send.message, format: "html" } });
    expectInvalid({ ...send, message: { ...send.message, refs: [...refs, ...refs.slice(-1)] } });
  });

  test("keeps retired requests decodable without allowing a successful retired result", () => {
    for (const { op } of retiredRequests) {
      expectValid(reply(op, { tag: "error", code: "no_route" }));
      expectInvalid(reply(op, { tag: "ok", value: {} }));
      expectInvalid(
        reply(op, {
          tag: "ok",
          value: { publication: { publisher: to, key: "k", revision: 1 }, active: true, lease: 1 },
        }),
      );
    }
  });

  test.each(["send", "deliver"])(
    "requires compact %s outcomes with exact codes and overload resources",
    (op) => {
      for (const code of negatives) {
        expectValid(reply(op, { tag: "not_admitted", ...compactId, code }));
      }
      for (const resource of resources) {
        expectValid(reply(op, { tag: "not_admitted", ...compactId, code: "overloaded", resource }));
      }
      expectInvalid(reply(op, { tag: "not_admitted", ...compactId, code: "overloaded" }));
      expectInvalid(
        reply(op, { tag: "not_admitted", ...compactId, code: "forbidden", resource: "inbox" }),
      );
      expectInvalid(
        reply(op, {
          tag: "admitted",
          ...compactId,
          durable: false,
          correlation: "verified",
          binding: to,
        }),
      );
      expectValid(
        reply(op, { tag: "admitted", ...compactId, durable: true, correlation: "verified" }),
      );
    },
  );

  test("keeps unknown admission send-only and register-specific errors operation-bound", () => {
    for (const code of ["unavailable", "protocol_error", "cancelled"]) {
      expectValid(reply("send", { tag: "unknown", ...compactId, code }));
      expectInvalid(reply("deliver", { tag: "unknown", ...compactId, code }));
    }
    for (const code of ["protocol_error", "cancelled"]) {
      expectValid(reply("send", { tag: "not_admitted", ...compactId, code }));
      expectInvalid(reply("deliver", { tag: "not_admitted", ...compactId, code }));
    }
    for (const code of ["already_registered", "descriptor_too_large"]) {
      expectValid(reply("register", { tag: "error", code }));
      expectInvalid(reply("close", { tag: "error", code }));
    }
    expectInvalid(reply("register", { tag: "ok", value: {} }));
  });

  test.each([
    ["close", "local-client"],
    ["gateway.restart", "local-client"],
    ["ping", "remote-link"],
    ["unwatch", "remote-link"],
  ] as const)("accepts the canonical %s acknowledgement but not extra fields", (op, role) => {
    expectValid(reply(op, { tag: "ok", value: {} }), role);
    const extra = reply(op, { tag: "ok", value: { extra: true } });
    expect(() => decodeFrame(frameBytes(JSON.stringify(extra)), role)).toThrow(ProtocolError);
    expect(() => encodeFrame(extra, role)).toThrow(ProtocolError);
  });

  test("binds restart acknowledgements and config mismatch replies to their allowed roles", () => {
    const ack = reply("gateway.restart", { tag: "ok", value: {} });
    expectValid(ack);
    for (const role of ["remote-link", "gateway-forward", "adapter-delivery"] as const) {
      expectInvalid(ack, role);
    }
    const mismatch = reply("register", { tag: "error", code: "config_mismatch" });
    expectValid(mismatch, "local-client");
    expectValid(mismatch, "adapter-delivery");
    expectInvalid(mismatch, "gateway-forward");
    expectInvalid(mismatch, "remote-link");
  });

  test("keeps link status and link-down outcomes on their intended roles", () => {
    expectValid(linkState, "adapter-delivery");
    for (const role of ["local-client", "remote-link", "gateway-forward"] as const) {
      expectInvalid(linkState, role);
    }
    const down = reply("send", { tag: "not_admitted", ...compactId, code: "link_down" });
    expectValid(down, "local-client");
    expectValid(down, "adapter-delivery");
    expectInvalid(down, "remote-link");
    expectInvalid(down, "gateway-forward");
  });
});

describe("protocol field boundaries", () => {
  test.each([`x${head.rid}`, `${head.rid}x`])("requires a whole random ID, not %s", (rid) => {
    expectInvalid({ ...register, rid });
  });

  test("keeps controls out of peer identity, including the last C0 code point", () => {
    expectInvalid({ ...register, label: "A\u001fB" });
    expectInvalid({ ...send, to: { ...to, sessionId: "A\u001fB" } });
  });

  test("rejects signed zero without first serializing it to unsigned zero", () => {
    expect(() => validateFrame({ ...send, budgetMs: -0 }, "local-client")).toThrow(ProtocolError);
    expect(() =>
      decodeFrame(
        frameBytes(
          JSON.stringify({ ...send, budgetMs: 0 }).replace('"budgetMs":0', '"budgetMs":-0'),
        ),
        "local-client",
      ),
    ).toThrow(ProtocolError);
  });

  test.each(["none", "verified", "unresolved"])(
    "round-trips the %s compact correlation",
    (correlation) => {
      expectValid(
        reply("deliver", { tag: "admitted", ...compactId, correlation, durable: false }),
        "adapter-delivery",
      );
    },
  );

  test.each(["overflow", "policy_changed"])(
    "round-trips roster invalidation due to %s",
    (reason) => {
      expectValid({ ...head, op: "roster.event", event: { tag: "invalidated", reason } });
    },
  );
});
