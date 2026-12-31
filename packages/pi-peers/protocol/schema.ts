import { Schema } from "effect";

export const MAX_AUTHORED_BYTES = 24_576;

function noControls(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;

    if (code <= 31 || (code >= 127 && code <= 159)) {
      return false;
    }
  }

  return true;
}

function text(maximum: number, controls = true) {
  return Schema.String.check(
    Schema.makeFilter<string>(
      (value) =>
        value.length > 0 &&
        value.isWellFormed() &&
        Buffer.byteLength(value, "utf8") <= maximum &&
        (controls || noControls(value)),
    ),
  );
}

const randomId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));
const machineId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u));
const key = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u));

const natural = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  Schema.makeFilter<number>((value) => !Object.is(value, -0)),
);

const revision = natural;
export const MAX_BUDGET_MS = 60_000;
const budgetMs = natural.check(Schema.isLessThanOrEqualTo(MAX_BUDGET_MS));
const label = text(128, false);

const scopeIds = (maximum: number) =>
  Schema.Array(key).check(
    Schema.makeFilter<ReadonlyArray<string>>(
      (values) =>
        values.length > 0 && values.length <= maximum && new Set(values).size === values.length,
    ),
  );

const boundedArray = <S extends Schema.Constraint>(item: S, maximum: number) =>
  Schema.Array(item).check(
    Schema.makeFilter<ReadonlyArray<S["Type"]>>((values) => values.length <= maximum),
  );

const Peer = Schema.Struct({
  machineId,
  sessionId: text(256, false),
  runtimeNonce: randomId,
});

export type PeerRef = typeof Peer.Type;

const work = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("request"), origin: Peer, requestId: randomId }),
  Schema.Struct({ kind: Schema.Literal("publication"), publisher: Peer, key }),
]);

const status = Schema.Literals([
  "accepted",
  "declined",
  "needs_clarification",
  "planned",
  "in_progress",
  "blocked",
  "completed",
  "failed",
  "cancelled",
]);

const format = Schema.Literals(["text", "markdown", "git-diff", "git-format-patch"]);

const refs = boundedArray(
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("publication"), publisher: Peer, key, revision }),
    Schema.Struct({
      kind: Schema.Literal("resource"),
      machineId,
      locator: text(1024, false),
      label: Schema.optionalKey(label),
    }),
  ]),
  8,
);

const reportFields = {
  work: Schema.optionalKey(work),
  status: Schema.optionalKey(status),
  refs: Schema.optionalKey(refs),
};

const Message = Schema.Struct({
  id: randomId,
  kind: Schema.Literals(["request", "reply", "update"]),
  content: text(MAX_AUTHORED_BYTES),
  format,
  ...reportFields,
  replyTo: Schema.optionalKey(Schema.Struct({ sender: Peer, messageId: randomId })),
}).check(
  Schema.makeFilter(
    (message) =>
      (message.kind !== "reply" || message.replyTo !== undefined) &&
      (message.kind !== "request" || message.status === undefined),
  ),
);

export type Message = typeof Message.Type;

const descriptor = Schema.Struct({ peer: Peer, label, scopeIds: scopeIds(4) });
const retiredRouting = { from: Schema.optionalKey(Peer), publisher: Peer, scopeId: key };
const head = { v: Schema.Literal(2), rid: randomId };

const requests = [
  Schema.Struct({
    ...head,
    op: Schema.Literal("register"),
    expectedConfigSha256: Schema.optionalKey(
      Schema.String.check(
        Schema.makeFilter<string>((value) => value.length === 64 && /^[0-9a-f]{64}$/u.test(value)),
      ),
    ),
    sessionId: text(256, false),
    runtimeNonce: randomId,
    scopeIds: scopeIds(4),
    label,
  }),
  Schema.Struct({ ...head, op: Schema.Literal("close") }),
  Schema.Struct({ ...head, op: Schema.Literal("gateway.restart"), expectedMachineId: machineId }),
  Schema.Struct({ ...head, op: Schema.Literal("ping") }),
  Schema.Struct({
    ...head,
    op: Schema.Literal("discover"),
    scopeIds: scopeIds(64),
    watch: Schema.Boolean,
  }),
  Schema.Struct({ ...head, op: Schema.Literal("unwatch"), watchRid: randomId }),
  Schema.Struct({
    ...head,
    op: Schema.Literal("send"),
    from: Schema.optionalKey(Peer),
    to: Peer,
    scopeId: key,
    budgetMs,
    message: Message,
  }),
  Schema.Struct({
    ...head,
    op: Schema.Literal("deliver"),
    from: Peer,
    to: Peer,
    scopeId: key,
    budgetMs,
    message: Message,
  }),
  Schema.Struct({
    ...head,
    op: Schema.Literal("state.get"),
    ...retiredRouting,
    key,
    expectedRevision: Schema.optionalKey(revision),
  }),
  Schema.Struct({ ...head, op: Schema.Literal("state.list"), ...retiredRouting }),
  Schema.Struct({ ...head, op: Schema.Literal("interest.add"), ...retiredRouting, work }),
  Schema.Struct({ ...head, op: Schema.Literal("interest.remove"), ...retiredRouting, work }),
] as const;

const resource = Schema.Literals([
  "registrations",
  "inbox",
  "receipts",
  "relations",
  "operations",
  "buffers",
  "watch",
]);

const baseCodes = ["forbidden", "unavailable"] as const;
const routedCodes = [...baseCodes, "no_route"] as const;

const deliveryCodes = [
  ...routedCodes,
  "id_conflict",
  "invalid_correlation",
  "delivery_too_large",
  "expired",
] as const;

const sendCodes = [...deliveryCodes, "protocol_error", "cancelled"] as const;

function failure<const C extends ReadonlyArray<string>>(codes: C) {
  return Schema.Union([
    Schema.Struct({ tag: Schema.Literal("error"), code: Schema.Literals(codes) }),
    Schema.Struct({ tag: Schema.Literal("error"), code: Schema.Literal("overloaded"), resource }),
  ]);
}

export const retiredOps = ["state.get", "state.list", "interest.add", "interest.remove"] as const;

function refused<const O extends string>(op: O) {
  return Schema.Struct({
    ...head,
    op: Schema.Literal("result"),
    forOp: Schema.Literal(op),
    outcome: failure(routedCodes),
  });
}

function result<
  const O extends string,
  S extends Schema.Constraint,
  const C extends ReadonlyArray<string>,
>(op: O, value: S, codes: C) {
  return Schema.Struct({
    ...head,
    op: Schema.Literal("result"),
    forOp: Schema.Literal(op),
    outcome: Schema.Union([Schema.Struct({ tag: Schema.Literal("ok"), value }), failure(codes)]),
  });
}

const admittedOutcome = Schema.Struct({
  tag: Schema.Literal("admitted"),
  messageId: randomId,
  correlation: Schema.Literals(["none", "verified", "unresolved"]),
  durable: Schema.Boolean,
});

const overloadedOutcome = Schema.Struct({
  tag: Schema.Literal("not_admitted"),
  messageId: randomId,
  code: Schema.Literal("overloaded"),
  resource,
});

const deliveryOutcome = Schema.Union([
  admittedOutcome,
  overloadedOutcome,
  Schema.Struct({
    tag: Schema.Literal("not_admitted"),
    messageId: randomId,
    code: Schema.Literals(deliveryCodes),
  }),
]);

const sendOutcome = Schema.Union([
  admittedOutcome,
  overloadedOutcome,
  Schema.Struct({
    tag: Schema.Literal("not_admitted"),
    messageId: randomId,
    code: Schema.Literals([...sendCodes, "link_down"]),
  }),
  Schema.Struct({
    tag: Schema.Literal("unknown"),
    messageId: randomId,
    code: Schema.Literals(["unavailable", "protocol_error", "cancelled"]),
  }),
]);

const emptyAck = Schema.Record(Schema.String, Schema.Never);

const results = [
  result("register", Schema.Struct({ peer: Peer, scopeIds: scopeIds(4) }), [
    ...baseCodes,
    "config_mismatch",
    "already_registered",
    "descriptor_too_large",
  ]),
  result("close", emptyAck, baseCodes),
  result("gateway.restart", emptyAck, baseCodes),
  result("ping", emptyAck, baseCodes),
  result("unwatch", emptyAck, baseCodes),
  result(
    "discover",
    Schema.Struct({ peers: boundedArray(descriptor, 60), watching: Schema.Boolean }),
    baseCodes,
  ),
  ...retiredOps.map((op) => refused(op)),
  Schema.Struct({
    ...head,
    op: Schema.Literal("result"),
    forOp: Schema.Literal("send"),
    outcome: sendOutcome,
  }),
  Schema.Struct({
    ...head,
    op: Schema.Literal("result"),
    forOp: Schema.Literal("deliver"),
    outcome: deliveryOutcome,
  }),
] as const;

const event = Schema.Struct({
  ...head,
  op: Schema.Literal("roster.event"),
  event: Schema.Union([
    Schema.Struct({ tag: Schema.Literal("upsert"), peer: descriptor }),
    Schema.Struct({ tag: Schema.Literal("remove"), peer: Peer }),
    Schema.Struct({
      tag: Schema.Literal("invalidated"),
      reason: Schema.Literals(["overflow", "policy_changed"]),
    }),
  ]),
});

const linkStates = ["up", "down", "probing"] as const;

const linkState = Schema.Struct({
  ...head,
  op: Schema.Literal("link.state"),
  machineId,
  state: Schema.Literals(linkStates),
  since: natural,
  nextProbe: Schema.optionalKey(natural),
});

export const Frame = Schema.Union([...requests, ...results, event, linkState]);

export type Frame = typeof Frame.Type;

export type WorkRef = typeof work.Type;
