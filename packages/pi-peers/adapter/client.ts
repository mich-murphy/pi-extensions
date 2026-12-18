import { setTimeout as delay } from "node:timers/promises";
import { Schema } from "effect";
import type { Types } from "effect";
import type { Frame, Message, PeerRef } from "../protocol/schema.js";
import type { Configuration } from "./config.js";
import { LinkTable } from "./links.js";
import type { LinkState } from "./links.js";
import { validateBoundReply } from "./replies.js";
import { dispatchFailure, remainingBudget, SEND_BUDGET_MS, sendWithRetries } from "./send.js";
import type { Delay, SendOutcome, SendRefusal } from "./send.js";
import { connectTransport, ConnectionFailureError, freshId } from "./transport.js";
import type { Connection, LinkFrame, Reply, Request } from "./transport.js";
import { waitFor } from "./wait.js";

type Descriptor = Extract<
  Extract<Frame, { op: "result"; forOp: "discover" }>["outcome"],
  { tag: "ok" }
>["value"]["peers"][number];

const ACTIVE_OPERATIONS = 8;
const WAITING_SENDS = ACTIVE_OPERATIONS * 2;

type WaitingFailure = "cancelled" | "expired" | "overloaded";

const validGatewaySnapshot = Schema.is(
  Schema.Struct({ gatewaySha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)) }),
);

export type EnsureGateway = (
  deadline: number,
  signal: AbortSignal,
) => Promise<{ gatewaySha256?: string | number | undefined } | null | undefined>;

export type { LinkState } from "./links.js";

function outdated(error: ConnectionFailureError): boolean {
  return error.possible && (error.peerClosed || error.code === "protocol_error");
}

export type ClientOptions = {
  config: Configuration;
  peer: PeerRef;
  incoming: (request: Request) => Reply;
  statusChanged: () => void;
  linkChanged?: () => void;
  ensureGateway?: EnsureGateway;
  delay?: Delay | undefined;
};

class ConfigurationMismatchError extends ConnectionFailureError {
  constructor() {
    super("unavailable", false);
  }
}

function retryableReconnect(error: unknown, guarded: boolean): boolean {
  return (
    error instanceof ConnectionFailureError &&
    error.code === "unavailable" &&
    !(guarded && error instanceof ConfigurationMismatchError)
  );
}

type ReconnectEpisode = {
  promise: Promise<void>;
  controller: AbortController;
  reviewedHash: string | undefined;
};

export class GatewayClient {
  private connection: Connection | undefined;
  private connecting: Promise<Connection> | undefined;
  private initialization: AbortController | undefined;
  private episode: ReconnectEpisode | undefined;
  private closed = false;
  private readonly lifetime = new AbortController();
  private generation = 0;
  private active = 0;
  private recoveringSends = 0;
  private readonly waitingSends = new Set<() => void>();
  private scopes = new Set<string>();
  private watch: { rid: string; scopes: ReadonlySet<string>; ready: boolean } | undefined;
  private readonly peers = new Map<string, Descriptor>();
  private diagnostic = "disconnected";
  private generationPending = false;
  private registeredHash: string | undefined;
  private registerRid: string | undefined;
  private readonly linkTable = new LinkTable();
  constructor(private readonly options: ClientOptions) {}
  async recoverForTool(timing?: {
    deadline: number;
    signal?: AbortSignal | undefined;
  }): Promise<void> {
    if (this.options.ensureGateway === undefined || this.connection !== undefined) {
      return;
    }

    if (timing === undefined) {
      await this.reconnect(this.lifetime.signal);

      return;
    }

    const signal = this.combinedSignal(timing.signal);

    if (signal.aborted || remainingBudget(timing.deadline) === 0) {
      throw new ConnectionFailureError(signal.aborted ? "cancelled" : "unavailable", false);
    }

    if (
      this.active + this.waitingSends.size + this.recoveringSends >=
      ACTIVE_OPERATIONS + WAITING_SENDS
    ) {
      throw new ConnectionFailureError("overloaded", false);
    }

    this.recoveringSends += 1;

    try {
      await waitFor(
        this.episode?.promise ?? this.reconnect(this.lifetime.signal),
        timing.deadline,
        signal,
      );
    } finally {
      this.recoveringSends -= 1;
    }
  }
  private combinedSignal(signal?: AbortSignal): AbortSignal {
    return signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([signal, this.lifetime.signal]);
  }
  links(): ReadonlyArray<LinkState> {
    return this.linkTable.list();
  }
  linkDown(machineId: string): boolean {
    return this.linkTable.down(machineId);
  }
  private link(frame: LinkFrame): void {
    if (frame.rid !== this.registerRid) {
      throw new ConnectionFailureError("protocol_error", false);
    }

    if (this.linkTable.apply(frame)) {
      this.options.linkChanged?.();
    }
  }
  private clearLinks(): void {
    if (this.linkTable.clear()) {
      this.options.linkChanged?.();
    }
  }
  effectiveScopes(): ReadonlySet<string> {
    return this.scopes;
  }
  isClosed(): boolean {
    return this.closed;
  }
  registeredConfigSha256(): string | undefined {
    return this.connection === undefined ? undefined : this.registeredHash;
  }
  connectionWitness(): (() => boolean) | undefined {
    const connection = this.connection;
    return connection?.isOpen() === true
      ? () => this.connection === connection && connection.isOpen()
      : undefined;
  }
  status() {
    return {
      status: this.diagnostic,
      connected: this.connection !== undefined,
      scopes: [...this.scopes],
      operations: this.active,
      watching: this.watch !== undefined,
    };
  }
  private validateReply(request: Request, reply: Reply): void {
    validateBoundReply(request, reply, this.options.peer);

    if (
      request.op !== "discover" ||
      !request.watch ||
      this.watch?.rid !== request.rid ||
      reply.forOp !== "discover" ||
      reply.outcome.tag !== "ok"
    ) {
      return;
    }

    this.watch.ready = true;
    this.peers.clear();

    for (const descriptor of reply.outcome.value.peers) {
      this.peers.set(JSON.stringify(descriptor.peer), descriptor);
    }
  }
  private roster(event: Extract<Frame, { op: "roster.event" }>): void {
    if (this.watch?.rid !== event.rid) {
      return;
    }

    if (event.event.tag === "invalidated") {
      this.watch = undefined;
      this.peers.clear();

      return;
    }

    if (event.event.tag === "remove") {
      this.peers.delete(JSON.stringify(event.event.peer));

      return;
    }

    const descriptor = event.event.peer;

    if (descriptor.scopeIds.some((scope) => this.watch?.scopes.has(scope) !== true)) {
      throw new Error("Roster event names an unwatched scope");
    }

    const key = JSON.stringify(descriptor.peer);

    if (!this.peers.has(key) && this.peers.size >= 60) {
      throw new Error("Roster has too many peers");
    }

    this.peers.set(key, descriptor);
  }
  private async connect(
    deadline: number,
    callerSignal?: AbortSignal,
    episode?: ReconnectEpisode,
  ): Promise<Connection> {
    const signal =
      callerSignal === undefined
        ? this.lifetime.signal
        : AbortSignal.any([callerSignal, this.lifetime.signal]);

    if (this.closed || signal.aborted) {
      throw new ConnectionFailureError("cancelled", false);
    }

    if (deadline <= performance.now()) {
      throw new ConnectionFailureError("unavailable", false);
    }

    const guarded = this.episode;
    if (guarded?.reviewedHash !== undefined && guarded !== episode) {
      await waitFor(guarded.promise, deadline, signal);
      return this.reviewedConnection(guarded.reviewedHash);
    }

    if (this.connection !== undefined) {
      return episode?.reviewedHash === undefined
        ? this.connection
        : this.reviewedConnection(episode.reviewedHash);
    }

    if (this.connecting === undefined) {
      const pending = this.initialize(episode?.reviewedHash);
      this.connecting = pending;
      void pending
        .finally(() => {
          if (this.connecting === pending) {
            this.connecting = undefined;
          }
        })
        .catch(() => undefined);
    }

    const connected = await waitFor(
      this.connecting,
      deadline,
      this.initialization === undefined
        ? signal
        : AbortSignal.any([signal, this.initialization.signal]),
    );
    return episode?.reviewedHash === undefined
      ? connected
      : this.reviewedConnection(episode.reviewedHash);
  }
  private reviewedConnection(hash: string): Connection {
    if (this.connection === undefined || this.registeredHash !== hash) {
      throw new ConfigurationMismatchError();
    }
    return this.connection;
  }
  private async expectedConfiguration(
    deadline: number,
    signal: AbortSignal,
    current: () => boolean,
    reviewedHash?: string,
  ): Promise<string | undefined> {
    const ensure = this.options.ensureGateway;

    if (ensure === undefined) {
      return reviewedHash;
    }

    try {
      const snapshot = await ensure(deadline, signal);

      if (!validGatewaySnapshot(snapshot)) {
        throw new ConnectionFailureError("protocol_error", false);
      }

      return reviewedHash ?? snapshot.gatewaySha256;
    } catch (error) {
      if (current()) {
        this.diagnostic = "activation_unconfirmed";
        this.options.statusChanged();
      }

      throw error;
    }
  }
  private disconnected(code: string): void {
    const established = this.connection !== undefined;
    this.connection = undefined;
    this.scopes.clear();
    this.watch = undefined;
    this.peers.clear();
    this.clearLinks();
    this.diagnostic = this.generationPending ? "activation_pending" : code;
    this.options.statusChanged();

    if (established && this.options.ensureGateway !== undefined && !this.closed) {
      queueMicrotask(() => {
        void this.reconnect(this.lifetime.signal).catch(() => undefined);
      });
    }
  }
  private registration(rid: string, expected: string | undefined): Request {
    type Registration = Extract<Request, { op: "register" }>;

    const request: Types.Mutable<Registration> = {
      v: 2,
      op: "register",
      rid,
      sessionId: this.options.peer.sessionId,
      runtimeNonce: this.options.peer.runtimeNonce,
      scopeIds: this.options.config.scopeIds,
      label: this.options.config.label,
    };

    if (expected !== undefined) {
      request.expectedConfigSha256 = expected;
    }

    return request;
  }
  private async register(
    connection: Connection,
    attempt: {
      expected: string | undefined;
      deadline: number;
      signal: AbortSignal;
      current: () => boolean;
    },
  ): Promise<Connection> {
    const { expected, deadline, signal, current } = attempt;

    const abort = () => {
      connection.close();
    };

    signal.addEventListener("abort", abort, { once: true });
    const rid = freshId();
    this.registerRid = rid;

    try {
      const reply = await connection.request(this.registration(rid, expected), deadline, signal);

      if (!current()) {
        throw new ConnectionFailureError("cancelled", false);
      }

      return this.registered(connection, reply, expected);
    } catch (error) {
      connection.close();
      this.registrationFailed(
        current() && expected !== undefined,
        current() && error instanceof ConnectionFailureError && outdated(error),
      );
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  private registered(connection: Connection, reply: Reply, expected?: string): Connection {
    if (reply.outcome.tag === "error" && reply.outcome.code === "config_mismatch") {
      this.generationPending = true;
      throw new ConfigurationMismatchError();
    }

    if (reply.forOp !== "register" || reply.outcome.tag !== "ok") {
      throw new ConnectionFailureError("unavailable", false);
    }

    this.scopes = new Set(reply.outcome.value.scopeIds);
    this.connection = connection;
    this.registeredHash = expected;
    this.generationPending = false;
    this.diagnostic = "connected";
    this.options.statusChanged();

    return connection;
  }
  private registrationFailed(activation: boolean, olderGateway: boolean): void {
    if (olderGateway && !this.generationPending) {
      this.diagnostic = "gateway_outdated";
      this.options.statusChanged();

      return;
    }

    if (activation) {
      this.diagnostic = this.generationPending ? "activation_pending" : "activation_unconfirmed";
      this.options.statusChanged();
    }
  }
  private async initialize(reviewedHash?: string): Promise<Connection> {
    const deadline = performance.now() + 5000;
    const controller = new AbortController();
    this.initialization = controller;
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
    const generation = ++this.generation;
    const current = () => !this.closed && generation === this.generation && !signal.aborted;

    const pending = (async () => {
      const expected = await this.expectedConfiguration(deadline, signal, current, reviewedHash);

      if (!current()) {
        throw new ConnectionFailureError("cancelled", false);
      }

      const connection = await connectTransport({
        socketPath: this.options.config.socketPath,
        deadline,
        signal,
        incoming: this.options.incoming,
        event: (event) => {
          if (current()) {
            this.roster(event);
          }
        },
        link: (frame) => {
          if (current()) {
            this.link(frame);
          }
        },
        validateReply: (request, reply) => {
          if (current()) {
            this.validateReply(request, reply);
          }
        },
        disconnected: (code) => {
          if (current()) {
            this.disconnected(code);
          }
        },
      });

      if (!current()) {
        connection.close();
        throw new ConnectionFailureError("cancelled", false);
      }

      return this.register(connection, { expected, deadline, signal, current });
    })();

    try {
      return await pending;
    } finally {
      if (this.initialization === controller) {
        this.initialization = undefined;
      }
    }
  }
  private async operation<A>(run: () => Promise<A>): Promise<A> {
    if (this.closed || this.active >= ACTIVE_OPERATIONS) {
      throw new ConnectionFailureError(this.closed ? "cancelled" : "overloaded", false);
    }

    this.active += 1;

    try {
      return await run();
    } finally {
      this.releaseOperation();
    }
  }
  private releaseOperation(): void {
    this.active -= 1;

    for (const dispatch of this.waitingSends) {
      dispatch();

      if (this.active >= ACTIVE_OPERATIONS) {
        break;
      }
    }
  }
  private async acquireSendSlot(
    deadline: number,
    signal: AbortSignal,
  ): Promise<WaitingFailure | undefined> {
    const refused = dispatchFailure(deadline, signal);

    if (refused !== undefined) {
      return refused;
    }

    if (this.active < ACTIVE_OPERATIONS) {
      this.active += 1;

      return undefined;
    }

    if (this.waitingSends.size >= WAITING_SENDS) {
      return "overloaded";
    }

    return new Promise((resolve) => {
      const aborted = () => {
        finish("cancelled");
      };
      const timer = setTimeout(
        () => {
          finish("expired");
        },
        Math.ceil(deadline - performance.now()),
      );
      const dispatch = () => {
        const code = dispatchFailure(deadline, signal);

        if (code === undefined) {
          this.active += 1;
        }

        finish(code);
      };
      const finish = (code: WaitingFailure | undefined) => {
        this.waitingSends.delete(dispatch);
        clearTimeout(timer);
        signal.removeEventListener("abort", aborted);
        resolve(code);
      };

      this.waitingSends.add(dispatch);
      signal.addEventListener("abort", aborted, { once: true });
    });
  }
  async request(
    request: Request,
    signal?: AbortSignal,
    deadline = performance.now() + 15_000,
  ): Promise<Reply> {
    const connection = await this.connect(deadline, signal);

    return connection.request(request, deadline, signal);
  }
  async reconnect(signal?: AbortSignal, fresh = false, reviewedHash?: string): Promise<void> {
    if (this.closed || signal?.aborted === true) {
      throw new ConnectionFailureError("cancelled", false);
    }

    const previous = this.episode;
    const fence = fresh || reviewedHash !== undefined;
    if (previous !== undefined && (previous.reviewedHash !== undefined || !fence)) {
      if (reviewedHash !== undefined && previous.reviewedHash !== reviewedHash) {
        throw new ConfigurationMismatchError();
      }
      return waitFor(previous.promise, performance.now() + 60_000, signal ?? this.lifetime.signal);
    }

    const controller = new AbortController();

    const episodeSignal = AbortSignal.any([
      this.lifetime.signal,
      controller.signal,
      ...(signal === undefined ? [] : [signal]),
    ]);

    const completion = Promise.withResolvers<undefined>();
    const episode = { promise: completion.promise, controller, reviewedHash };
    this.episode = episode;
    try {
      if (fence) {
        previous?.controller.abort();
        this.fenceTransport();
      }
      void this.operation(async () => {
        const deadline = performance.now() + 60_000;

        for (let attempt = 0; attempt < 6; attempt += 1) {
          try {
            // eslint-disable-next-line eslint/no-await-in-loop -- One bounded reconnect episode; attempts must be sequential.
            await this.connect(deadline, episodeSignal, episode);

            return;
          } catch (error) {
            if (
              !retryableReconnect(error, reviewedHash !== undefined) ||
              attempt === 5 ||
              performance.now() >= deadline
            ) {
              throw error;
            }

            try {
              const milliseconds = Math.min(4000, 100 * 2 ** attempt);
              // eslint-disable-next-line eslint/no-await-in-loop -- Retry backoff is sequential and consumes the same deadline.
              await (this.options.delay?.(milliseconds, episodeSignal) ??
                delay(milliseconds, undefined, { signal: episodeSignal }));
            } catch {
              throw new ConnectionFailureError("cancelled", false);
            }
          }
        }
      }).then(() => {
        completion.resolve(undefined);
        return undefined;
      }, completion.reject);

      await episode.promise;
    } finally {
      if (this.episode === episode) {
        this.episode = undefined;
      }
    }
  }
  private fenceTransport(): void {
    this.generation += 1;
    this.initialization?.abort();
    this.initialization = undefined;
    this.connecting = undefined;
    this.connection?.close();
    this.connection = undefined;
    this.scopes.clear();
    this.peers.clear();
    this.watch = undefined;
    this.clearLinks();
    this.diagnostic = "disconnected";
    this.options.statusChanged();
  }
  async send(
    to: PeerRef,
    scopeId: string,
    message: Message,
    signal?: AbortSignal,
    options?: { deadline: number; prepare: () => SendRefusal | undefined },
  ): Promise<SendOutcome> {
    const messageId = message.id;
    const deadline = options?.deadline ?? performance.now() + SEND_BUDGET_MS;
    const combined = this.combinedSignal(signal);
    const waitingFailure = await this.acquireSendSlot(deadline, combined);

    if (waitingFailure !== undefined) {
      return waitingFailure === "overloaded"
        ? { tag: "not_admitted", messageId, code: "overloaded", resource: "operations" }
        : { tag: "not_admitted", messageId, code: waitingFailure };
    }

    try {
      return await sendWithRetries({
        sender: this.options.peer,
        recipient: to,
        scopeId,
        message,
        deadline,
        prepare: options?.prepare,
        signal: combined,
        request: async (rid, expires) => {
          const connection = await this.connect(expires, combined);

          return connection.request(
            { v: 2, op: "send", rid, to, scopeId, budgetMs: remainingBudget(expires), message },
            expires,
            combined,
          );
        },
      });
    } finally {
      this.releaseOperation();
    }
  }
  async discover(
    scopeIds: ReadonlyArray<string>,
    watch: boolean,
    signal?: AbortSignal,
  ): Promise<Reply> {
    return this.operation(async () => {
      if (watch && this.watch !== undefined) {
        const scopesMatch =
          scopeIds.length === this.watch.scopes.size &&
          scopeIds.every((scope) => this.watch?.scopes.has(scope) === true);

        if (!this.watch.ready || !scopesMatch) {
          return {
            v: 2,
            op: "result",
            rid: freshId(),
            forOp: "discover",
            outcome: { tag: "error", code: "overloaded", resource: "watch" },
          };
        }

        return {
          v: 2,
          op: "result",
          rid: freshId(),
          forOp: "discover",
          outcome: {
            tag: "ok",
            value: { peers: [...this.peers.values()], watching: true },
          },
        };
      }

      const rid = freshId();

      if (watch) {
        this.watch = { rid, scopes: new Set(scopeIds), ready: false };
      }

      try {
        const reply = await this.request({ v: 2, op: "discover", rid, scopeIds, watch }, signal);

        if (watch && (reply.forOp !== "discover" || reply.outcome.tag !== "ok")) {
          this.clearWatch(rid);
        }

        return reply;
      } catch (error) {
        if (watch) {
          this.clearWatch(rid);
        }

        throw error;
      }
    });
  }
  private clearWatch(rid: string): void {
    if (this.watch?.rid === rid) {
      this.watch = undefined;
      this.peers.clear();
    }
  }
  close(): void {
    this.closed = true;
    this.lifetime.abort();
    this.fenceTransport();
  }
}
