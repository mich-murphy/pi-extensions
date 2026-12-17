import net from "node:net";
import { Effect, Schema } from "effect";
import {
  AgentInfoResponseSchema,
  AgentListResponseSchema,
  AgentPromptedResponseSchema,
  AgentStartedResponseSchema,
  HerdrAbortedError,
  HerdrConnectionError,
  HerdrProtocolError,
  HerdrRpcError,
  HerdrTimeoutError,
  MIN_PROTOCOL_VERSION,
  OkResponseSchema,
  OutputMatchedResponseSchema,
  PaneInfoResponseSchema,
  PaneLayoutResponseSchema,
  PaneListResponseSchema,
  PaneReadResponseSchema,
  PongResponseSchema,
  SessionSnapshotResponseSchema,
  TabCreatedResponseSchema,
  WireEnvelopeSchema,
  WorkspaceCreatedResponseSchema,
} from "./protocol.ts";
import type {
  AgentInfo,
  AgentStartedResponse,
  AgentStatus,
  HerdrError,
  OkResponse,
  OutputMatchedResponse,
  PaneInfo,
  PaneLayoutSnapshot,
  PaneReadResult,
  PongResponse,
  ReadFormat,
  ReadSource,
  SessionSnapshot,
  SplitDirection,
  TabCreatedResponse,
  WorkspaceCreatedResponse,
} from "./protocol.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const WAIT_TIMEOUT_BUFFER_MS = 10_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const NEWLINE_BYTE = 0x0a;
const WINDOWS_PIPE_PREFIX = /^\\\\[.?]\\pipe\\/iu;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

export type CallerContext = {
  readonly workspace_id: string | null;
  readonly tab_id: string | null;
  readonly pane_id: string | null;
};

export type HerdrEnvironment =
  | {
      readonly active: false;
      readonly reason: string;
    }
  | {
      readonly active: true;
      readonly endpoint: string;
      readonly caller: CallerContext;
    };

export type RequestOptions = {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | null | undefined;
};

type HerdrParams = Readonly<Record<string, Schema.Json | undefined>>;

export type HerdrTransport = {
  readonly request: (
    method: string,
    params: Readonly<Record<string, Schema.Json | undefined>>,
    options?: RequestOptions,
  ) => Effect.Effect<unknown, HerdrError>;
};

export type HerdrClient = {
  readonly ping: (options?: RequestOptions) => Effect.Effect<PongResponse, HerdrError>;
  readonly snapshot: (options?: RequestOptions) => Effect.Effect<SessionSnapshot, HerdrError>;
  readonly workspace: {
    readonly create: (
      params: {
        readonly cwd?: string | null;
        readonly label?: string | null;
        readonly focus?: boolean;
      },
      options?: RequestOptions,
    ) => Effect.Effect<WorkspaceCreatedResponse, HerdrError>;
    readonly close: (
      params: {
        readonly workspace_id: string;
        readonly close_group?: boolean;
      },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
  };
  readonly tab: {
    readonly create: (
      params: {
        readonly workspace_id?: string | null;
        readonly cwd?: string | null;
        readonly label?: string | null;
        readonly focus?: boolean;
      },
      options?: RequestOptions,
    ) => Effect.Effect<TabCreatedResponse, HerdrError>;
    readonly close: (
      params: { readonly tab_id: string },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
  };
  readonly pane: {
    readonly list: (
      params: { readonly workspace_id?: string | null },
      options?: RequestOptions,
    ) => Effect.Effect<ReadonlyArray<PaneInfo>, HerdrError>;
    readonly layout: (
      params: { readonly pane_id?: string | null },
      options?: RequestOptions,
    ) => Effect.Effect<PaneLayoutSnapshot, HerdrError>;
    readonly split: (
      params: {
        readonly direction: SplitDirection;
        readonly target_pane_id?: string | null;
        readonly workspace_id?: string | null;
        readonly cwd?: string | null;
        readonly focus?: boolean;
        readonly ratio?: number | null;
      },
      options?: RequestOptions,
    ) => Effect.Effect<PaneInfo, HerdrError>;
    readonly run: (
      params: { readonly pane_id: string; readonly command: string },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
    readonly sendText: (
      params: { readonly pane_id: string; readonly text: string },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
    readonly sendKeys: (
      params: { readonly pane_id: string; readonly keys: ReadonlyArray<string> },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
    readonly read: (
      params: {
        readonly pane_id: string;
        readonly source: ReadSource;
        readonly lines?: number | null;
        readonly format?: ReadFormat;
        readonly strip_ansi?: boolean;
      },
      options?: RequestOptions,
    ) => Effect.Effect<PaneReadResult, HerdrError>;
    readonly waitOutput: (
      params: {
        readonly pane_id: string;
        readonly source: ReadSource;
        readonly match:
          | { readonly type: "substring"; readonly value: string }
          | { readonly type: "regex"; readonly value: string };
        readonly lines?: number | null;
        readonly strip_ansi?: boolean;
        readonly timeout_ms?: number | null;
      },
      options?: RequestOptions,
    ) => Effect.Effect<OutputMatchedResponse, HerdrError>;
    readonly focus: (
      params: { readonly pane_id: string },
      options?: RequestOptions,
    ) => Effect.Effect<PaneInfo, HerdrError>;
    readonly rename: (
      params: { readonly pane_id: string; readonly label?: string | null },
      options?: RequestOptions,
    ) => Effect.Effect<PaneInfo, HerdrError>;
    readonly close: (
      params: { readonly pane_id: string },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
  };
  readonly agent: {
    readonly list: (
      options?: RequestOptions,
    ) => Effect.Effect<ReadonlyArray<AgentInfo>, HerdrError>;
    readonly get: (
      params: { readonly target: string },
      options?: RequestOptions,
    ) => Effect.Effect<AgentInfo, HerdrError>;
    readonly start: (
      params: {
        readonly name: string;
        readonly kind: string;
        readonly pane_id: string;
        readonly args?: ReadonlyArray<string>;
        readonly timeout_ms?: number | null;
      },
      options?: RequestOptions,
    ) => Effect.Effect<AgentStartedResponse, HerdrError>;
    readonly prompt: (
      params: {
        readonly target: string;
        readonly text: string;
        readonly wait?: {
          readonly timeout_ms?: number | null;
          readonly until?: ReadonlyArray<AgentStatus>;
        } | null;
      },
      options?: RequestOptions,
    ) => Effect.Effect<AgentInfo, HerdrError>;
    readonly wait: (
      params: {
        readonly target: string;
        readonly timeout_ms?: number | null;
        readonly until?: ReadonlyArray<AgentStatus>;
      },
      options?: RequestOptions,
    ) => Effect.Effect<AgentInfo, HerdrError>;
    readonly read: (
      params: {
        readonly target: string;
        readonly source: ReadSource;
        readonly lines?: number | null;
        readonly format?: ReadFormat;
        readonly strip_ansi?: boolean;
      },
      options?: RequestOptions,
    ) => Effect.Effect<PaneReadResult, HerdrError>;
    readonly sendKeys: (
      params: { readonly target: string; readonly keys: ReadonlyArray<string> },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse, HerdrError>;
    readonly focus: (
      params: { readonly target: string },
      options?: RequestOptions,
    ) => Effect.Effect<OkResponse | AgentInfo, HerdrError>;
  };
};

function nonEmpty(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : null;
}

export function resolveHerdrEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): HerdrEnvironment {
  if (env.HERDR_ENV !== "1") {
    return { active: false, reason: "not running inside a Herdr pane" };
  }

  const socketPath = nonEmpty(env.HERDR_SOCKET_PATH);

  if (socketPath === null) {
    return { active: false, reason: "HERDR_SOCKET_PATH is unset" };
  }

  const endpoint =
    platform === "win32" && !WINDOWS_PIPE_PREFIX.test(socketPath)
      ? `\\\\.\\pipe\\${socketPath}`
      : socketPath;

  return {
    active: true,
    endpoint,
    caller: {
      workspace_id: nonEmpty(env.HERDR_WORKSPACE_ID),
      tab_id: nonEmpty(env.HERDR_TAB_ID),
      pane_id: nonEmpty(env.HERDR_PANE_ID),
    },
  };
}

const decodeWireEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(WireEnvelopeSchema));

function parseEnvelope(
  method: string,
  expectedId: string,
  line: string,
): Effect.Effect<unknown, HerdrProtocolError | HerdrRpcError> {
  return decodeWireEnvelope(line).pipe(
    Effect.mapError(
      (): HerdrProtocolError | HerdrRpcError =>
        new HerdrProtocolError({ method, reason: "invalid JSON response envelope" }),
    ),
    Effect.flatMap((envelope): Effect.Effect<unknown, HerdrProtocolError | HerdrRpcError> => {
      if (envelope.id !== expectedId) {
        return Effect.fail(
          new HerdrProtocolError({
            method,
            reason: `mismatched response id (expected ${expectedId}, got ${envelope.id})`,
          }),
        );
      }

      if ("error" in envelope) {
        return Effect.fail(
          new HerdrRpcError({
            method,
            code: envelope.error.code,
            detail: envelope.error.message,
          }),
        );
      }

      return Effect.succeed(envelope.result);
    }),
  );
}

function decodeResult<T, I>(
  method: string,
  schema: Schema.Codec<T, I>,
  value: unknown,
): Effect.Effect<T, HerdrProtocolError> {
  return Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      (issue) => new HerdrProtocolError({ method, reason: `unexpected result: ${String(issue)}` }),
    ),
  );
}

function clampTimerMs(ms: number): number {
  if (!Number.isFinite(ms)) {
    return DEFAULT_TIMEOUT_MS;
  }

  return Math.min(MAX_TIMER_MS, Math.max(0, Math.trunc(ms)));
}

function waitTimeout(requestedMs: number | null | undefined): number | null {
  if (requestedMs === undefined || requestedMs === null) {
    return null;
  }

  return clampTimerMs(requestedMs + WAIT_TIMEOUT_BUFFER_MS);
}

function resolveWaitTimeout(
  options: RequestOptions | undefined,
  fallback: number | null,
): number | null {
  return options?.timeoutMs === undefined ? fallback : options.timeoutMs;
}

function decodeUtf8Strict(
  method: string,
  bytes: Buffer,
): Effect.Effect<string, HerdrProtocolError> {
  try {
    return Effect.succeed(UTF8_FATAL_DECODER.decode(bytes));
  } catch {
    return Effect.fail(new HerdrProtocolError({ method, reason: "invalid UTF-8 in response" }));
  }
}

function serializeRequestPayload(
  id: string,
  method: string,
  params: HerdrParams,
): string | undefined {
  try {
    return `${JSON.stringify({ id, method, params })}\n`;
  } catch {
    return undefined;
  }
}

export function createSocketTransport(endpoint: string): HerdrTransport {
  let sequence = 0;

  return {
    request: (method, params, options) =>
      Effect.suspend(() => {
        sequence += 1;
        const id = `pi-herdr:${sequence}`;
        const signal = options?.signal;
        const rawTimeoutMs =
          options?.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
        const timeoutMs = rawTimeoutMs === null ? null : clampTimerMs(rawTimeoutMs);

        return Effect.callback<string, HerdrError>((resume) => {
          if (signal?.aborted === true) {
            resume(Effect.fail(new HerdrAbortedError({ method })));

            return Effect.void;
          }

          const payload = serializeRequestPayload(id, method, params);

          if (payload === undefined) {
            resume(
              Effect.fail(
                new HerdrProtocolError({
                  method,
                  reason: "request params are not JSON-serializable",
                }),
              ),
            );

            return Effect.void;
          }

          let settled = false;
          let bufferedBytes = 0;
          const chunks: Array<Buffer> = [];
          let timer: ReturnType<typeof setTimeout> | undefined;

          const socket = net.createConnection(endpoint);

          const cleanup = (): void => {
            if (timer !== undefined) {
              clearTimeout(timer);
              timer = undefined;
            }

            if (signal !== undefined) {
              signal.removeEventListener("abort", onAbort);
            }

            socket.destroy();
          };

          const finish = (outcome: Effect.Effect<string, HerdrError>): void => {
            if (settled) {
              return;
            }

            settled = true;
            cleanup();
            resume(outcome);
          };

          const onAbort = (): void => {
            finish(Effect.fail(new HerdrAbortedError({ method })));
          };

          if (signal !== undefined) {
            signal.addEventListener("abort", onAbort, { once: true });
          }

          if (timeoutMs !== null) {
            timer = setTimeout(() => {
              finish(Effect.fail(new HerdrTimeoutError({ method, timeoutMs })));
            }, timeoutMs);
            timer.unref();
          }

          socket.on("error", (error) => {
            finish(Effect.fail(new HerdrConnectionError({ endpoint, reason: error.message })));
          });

          socket.on("connect", () => {
            socket.write(payload);
          });

          socket.on("data", (rawChunk: Buffer | string) => {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, "utf8");
            const newline = chunk.indexOf(NEWLINE_BYTE);

            if (newline !== -1) {
              const frameBytes = bufferedBytes + newline;

              if (frameBytes > MAX_RESPONSE_BYTES) {
                finish(
                  Effect.fail(
                    new HerdrProtocolError({
                      method,
                      reason: `response exceeded ${MAX_RESPONSE_BYTES} bytes`,
                    }),
                  ),
                );

                return;
              }

              const lineBytes = Buffer.concat([...chunks, chunk.subarray(0, newline)]);
              finish(decodeUtf8Strict(method, lineBytes));

              return;
            }

            bufferedBytes += chunk.length;

            if (bufferedBytes > MAX_RESPONSE_BYTES) {
              finish(
                Effect.fail(
                  new HerdrProtocolError({
                    method,
                    reason: `response exceeded ${MAX_RESPONSE_BYTES} bytes`,
                  }),
                ),
              );

              return;
            }

            chunks.push(chunk);
          });

          socket.on("end", () => {
            if (bufferedBytes === 0) {
              finish(
                Effect.fail(
                  new HerdrProtocolError({
                    method,
                    reason: "connection closed before a response line arrived",
                  }),
                ),
              );

              return;
            }

            const decoded = decodeUtf8Strict(method, Buffer.concat(chunks)).pipe(
              Effect.flatMap((text) => {
                const remaining = text.trim();

                return remaining.length > 0
                  ? Effect.succeed(remaining)
                  : Effect.fail(
                      new HerdrProtocolError({
                        method,
                        reason: "connection closed before a response line arrived",
                      }),
                    );
              }),
            );
            finish(decoded);
          });

          socket.on("close", () => {
            finish(
              Effect.fail(
                new HerdrConnectionError({
                  endpoint,
                  reason: "connection closed unexpectedly",
                }),
              ),
            );
          });

          return Effect.sync(() => {
            if (!settled) {
              settled = true;
              cleanup();
            }
          });
        }).pipe(Effect.flatMap((line) => parseEnvelope(method, id, line)));
      }),
  };
}

function call<T, I>(
  transport: HerdrTransport,
  method: string,
  params: HerdrParams,
  schema: Schema.Codec<T, I>,
  options?: RequestOptions,
): Effect.Effect<T, HerdrError> {
  return transport
    .request(method, params, options)
    .pipe(Effect.flatMap((raw) => decodeResult(method, schema, raw)));
}

function verifyProtocolVersion<T extends { readonly protocol: number }>(
  method: string,
  value: T,
): Effect.Effect<T, HerdrProtocolError> {
  return value.protocol < MIN_PROTOCOL_VERSION
    ? Effect.fail(
        new HerdrProtocolError({
          method,
          reason: `Herdr protocol ${value.protocol} is older than required protocol ${MIN_PROTOCOL_VERSION}`,
        }),
      )
    : Effect.succeed(value);
}

export function createHerdrClient(transport: HerdrTransport): HerdrClient {
  return {
    ping: (options) =>
      call(transport, "ping", {}, PongResponseSchema, options).pipe(
        Effect.flatMap((pong) => verifyProtocolVersion("ping", pong)),
      ),
    snapshot: (options) =>
      call(transport, "session.snapshot", {}, SessionSnapshotResponseSchema, options).pipe(
        Effect.flatMap((response) => verifyProtocolVersion("session.snapshot", response.snapshot)),
      ),
    workspace: {
      create: (params, options) =>
        call(transport, "workspace.create", params, WorkspaceCreatedResponseSchema, options),
      close: (params, options) =>
        call(transport, "workspace.close", params, OkResponseSchema, options),
    },
    tab: {
      create: (params, options) =>
        call(transport, "tab.create", params, TabCreatedResponseSchema, options),
      close: (params, options) => call(transport, "tab.close", params, OkResponseSchema, options),
    },
    pane: {
      list: (params, options) =>
        call(transport, "pane.list", params, PaneListResponseSchema, options).pipe(
          Effect.map((response) => response.panes),
        ),
      layout: (params, options) =>
        call(transport, "pane.layout", params, PaneLayoutResponseSchema, options).pipe(
          Effect.map((response) => response.layout),
        ),
      split: (params, options) =>
        call(transport, "pane.split", params, PaneInfoResponseSchema, options).pipe(
          Effect.map((response) => response.pane),
        ),
      run: (params, options) =>
        call(
          transport,
          "pane.send_input",
          { pane_id: params.pane_id, text: params.command, keys: ["enter"] },
          OkResponseSchema,
          options,
        ),
      sendText: (params, options) =>
        call(transport, "pane.send_text", params, OkResponseSchema, options),
      sendKeys: (params, options) =>
        call(transport, "pane.send_keys", params, OkResponseSchema, options),
      read: (params, options) =>
        call(transport, "pane.read", params, PaneReadResponseSchema, options).pipe(
          Effect.map((response) => response.read),
        ),
      waitOutput: (params, options) =>
        call(transport, "pane.wait_for_output", params, OutputMatchedResponseSchema, {
          ...options,
          timeoutMs: resolveWaitTimeout(options, waitTimeout(params.timeout_ms)),
        }),
      focus: (params, options) =>
        call(transport, "pane.focus", params, PaneInfoResponseSchema, options).pipe(
          Effect.map((response) => response.pane),
        ),
      rename: (params, options) =>
        call(transport, "pane.rename", params, PaneInfoResponseSchema, options).pipe(
          Effect.map((response) => response.pane),
        ),
      close: (params, options) => call(transport, "pane.close", params, OkResponseSchema, options),
    },
    agent: {
      list: (options) =>
        call(transport, "agent.list", {}, AgentListResponseSchema, options).pipe(
          Effect.map((response) => response.agents),
        ),
      get: (params, options) =>
        call(transport, "agent.get", params, AgentInfoResponseSchema, options).pipe(
          Effect.map((response) => response.agent),
        ),
      start: (params, options) =>
        call(transport, "agent.start", params, AgentStartedResponseSchema, {
          ...options,
          timeoutMs: resolveWaitTimeout(
            options,
            waitTimeout(params.timeout_ms ?? DEFAULT_TIMEOUT_MS),
          ),
        }),
      prompt: (params, options) =>
        call(transport, "agent.prompt", params, AgentPromptedResponseSchema, {
          ...options,
          timeoutMs: resolveWaitTimeout(
            options,
            params.wait !== undefined && params.wait !== null
              ? waitTimeout(params.wait.timeout_ms)
              : DEFAULT_TIMEOUT_MS,
          ),
        }).pipe(Effect.map((response) => response.agent)),
      wait: (params, options) =>
        call(transport, "agent.wait", params, AgentInfoResponseSchema, {
          ...options,
          timeoutMs: resolveWaitTimeout(options, waitTimeout(params.timeout_ms)),
        }).pipe(Effect.map((response) => response.agent)),
      read: (params, options) =>
        call(transport, "agent.read", params, PaneReadResponseSchema, options).pipe(
          Effect.map((response) => response.read),
        ),
      sendKeys: (params, options) =>
        call(transport, "agent.send_keys", params, OkResponseSchema, options),
      focus: (params, options) =>
        call(
          transport,
          "agent.focus",
          params,
          Schema.Union([AgentInfoResponseSchema, OkResponseSchema]),
          options,
        ).pipe(
          Effect.map((response) => (response.type === "agent_info" ? response.agent : response)),
        ),
    },
  };
}
