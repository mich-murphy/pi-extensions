import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { lazyStream } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessageEvent,
  Model,
  Provider,
  SimpleStreamOptions,
  StreamOptions,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Result } from "effect";
import { PROVIDER, REWRITE_PROVIDER, STAND_IN_MODEL } from "./contract.ts";
import type { RunRule } from "./contract.ts";
import { finalRewriteError } from "./failure.ts";
import { outgoingMessages } from "./rewrite-input.ts";
import type { buildRewriteInput } from "./rewrite-input.ts";
import { runSelectedRewriteRules } from "./rewrite.ts";
import type { RewriteResult, SelectedRewriteRule } from "./rewrite.ts";
import type { RouterStore } from "./store.ts";

export type Dispatch = {
  readonly target: Model<Api>;
  readonly revised: RewriteResult;
  readonly options: SimpleStreamOptions;
};

export type StandInRequest = {
  readonly virtual: Model<Api>;
  readonly registry: Pick<ModelRegistry, "streamSimple">;
  readonly repeatable: boolean;
  readonly signal?: AbortSignal | undefined;
  readonly prepare: (
    messages: TranscriptContext["messages"],
    options: SimpleStreamOptions,
  ) => Promise<Dispatch>;
};

function recordImpact(event: AssistantMessageEvent, impact: RewriteResult["impact"]): void {
  if (event.type !== "done" && event.type !== "error") {
    return;
  }
  const answer = event.type === "done" ? event.message : event.error;
  answer.diagnostics = [
    ...(answer.diagnostics ?? []),
    {
      type: "pi_messages_rewrite",
      timestamp: Date.now(),
      details: {
        policyId: impact.policyId,
        policyVersion: impact.policyVersion,
        changed: impact.changed,
        tokenCountChange: impact.estimatedInputTokensDelta,
        messageCountChange: impact.messagesAfter - impact.messagesBefore,
        systemPromptChanged: impact.systemPromptChanged,
      },
    },
  ];
}

type SharedState = {
  readonly awaitingLookup: Set<Model<Api>>;
  readonly requests: WeakMap<Model<Api>, StandInRequest>;
  authWork?: AuthWork;
};

const STAND_IN_STATE = Symbol.for("pi-router.stand-in-provider-state");

type StandInProvider = Provider & { readonly [STAND_IN_STATE]?: SharedState };
export type StandInRegistry = Pick<
  ModelRegistry,
  | "getProvider"
  | "getRegisteredNativeProvider"
  | "getError"
  | "registerProvider"
  | "hasConfiguredAuth"
  | "refresh"
>;

function hasOverlay(registry: StandInRegistry, current: Provider | undefined): boolean {
  return (
    current !== registry.getRegisteredNativeProvider(REWRITE_PROVIDER) ||
    registry.getError()?.includes(`Provider "${REWRITE_PROVIDER}":`) === true
  );
}

function registerStandInState(registry: StandInRegistry, replace = false): SharedState | undefined {
  const current: StandInProvider | undefined = registry.getProvider(REWRITE_PROVIDER);
  if (hasOverlay(registry, current)) {
    return undefined;
  }
  const state = current?.[STAND_IN_STATE];
  if (current !== undefined && (state === undefined || !replace)) {
    return state;
  }
  const shared = state ?? { awaitingLookup: new Set(), requests: new WeakMap() };
  const provider = standInProvider(shared);
  registry.registerProvider(provider);
  return registry.getProvider(REWRITE_PROVIDER) === provider ? shared : undefined;
}

export function registerStandIn(registry: StandInRegistry, replace = false) {
  const state = registerStandInState(registry, replace);
  return state === undefined ? undefined : standInModels(state);
}

export function createStandIn({
  store,
  runRule,
}: {
  store: Pick<RouterStore, "resolveRewriteRules">;
  runRule: RunRule;
}) {
  function resolve({ profile }: ReturnType<typeof buildRewriteInput>) {
    const resolved = store.resolveRewriteRules(profile.contextRewritingComponents);
    if (Result.isSuccess(resolved)) {
      return resolved.success;
    }
    const failure = resolved.failure;
    const detail = "message" in failure ? failure.message : failure.error;
    const message =
      failure.status === 404
        ? `There is no active rewrite rule with the ID ${failure.id}.`
        : detail;
    throw finalRewriteError(`${PROVIDER}/${profile.id}`, { phase: "resolve", message });
  }

  async function rewrite(
    input: ReturnType<typeof buildRewriteInput>,
    rules: ReadonlyArray<SelectedRewriteRule>,
    signal?: AbortSignal,
  ): Promise<RewriteResult> {
    signal?.throwIfAborted();
    const result = await runSelectedRewriteRules({ input, rules, runRule, signal });
    signal?.throwIfAborted();
    if (Result.isFailure(result)) {
      throw finalRewriteError(`${PROVIDER}/${input.profile.id}`, result.failure);
    }
    return result.success;
  }

  return { resolve, rewrite };
}

const AUTH_WAIT_MS = 1500;
const AUTH_OBSERVE_MS = 600;
const AUTH_CHECK_MS = 5;

type AuthWork = { finishedAt: number };
type AuthRegistry = Pick<ModelRegistry, "hasConfiguredAuth" | "refresh">;

async function refreshAuth(
  registry: AuthRegistry,
  model: Model<Api>,
  signal: AbortSignal,
): Promise<void> {
  const scoped = async () =>
    registry.refresh({ providers: [REWRITE_PROVIDER], allowNetwork: false, signal });
  const refreshed = await scoped();
  if (!signal.aborted && !refreshed.aborted && !registry.hasConfiguredAuth(model)) {
    await scoped();
  }
}

function retryAuth(
  registry: AuthRegistry,
  model: Model<Api>,
  state: SharedState,
  started: number,
): void {
  if (state.authWork !== undefined && state.authWork.finishedAt >= started) {
    return;
  }
  const work = { finishedAt: Infinity };
  state.authWork = work;
  const signal = AbortSignal.timeout(AUTH_WAIT_MS);
  const finish = () => {
    work.finishedAt = Math.min(work.finishedAt, performance.now());
  };
  signal.addEventListener("abort", finish, { once: true });
  void refreshAuth(registry, model, signal)
    .catch(() => undefined)
    .finally(() => {
      signal.removeEventListener("abort", finish);
      finish();
      void Promise.resolve()
        .then(async () => registry.refresh({ allowNetwork: false }))
        .catch(() => undefined);
    });
}

async function waitForAuth(
  registry: AuthRegistry,
  model: Model<Api>,
  state: SharedState,
  signal?: AbortSignal,
): Promise<boolean> {
  const started = performance.now();
  async function observe(): Promise<boolean> {
    signal?.throwIfAborted();
    const now = performance.now();
    const elapsed = now - started;
    const remaining = AUTH_WAIT_MS - elapsed;
    if (remaining <= 0) {
      return false;
    }
    if (elapsed >= AUTH_OBSERVE_MS) {
      retryAuth(registry, model, state, started);
    }
    await delay(Math.min(AUTH_CHECK_MS, remaining), undefined, { signal }).catch(
      (error: unknown) => {
        signal?.throwIfAborted();
        throw error;
      },
    );
    return registry.hasConfiguredAuth(model) || observe();
  }
  return registry.hasConfiguredAuth(model) || observe();
}

function standInModels(state: SharedState) {
  const { awaitingLookup, requests } = state;

  function create(shape: Model<Api>, request: StandInRequest): Model<Api> {
    const { headers: _headers, ...fields } = shape;
    const model = {
      ...fields,
      [STAND_IN_MODEL]: true,
      id: `${request.virtual.id}/${randomUUID()}`,
      api: REWRITE_PROVIDER,
      provider: REWRITE_PROVIDER,
      baseUrl: "",
    };
    requests.set(model, request);
    return model;
  }

  async function offer(
    model: Model<Api>,
    registry: StandInRegistry,
    signal?: AbortSignal,
  ): Promise<"conflict" | "unavailable" | undefined> {
    const ready = await waitForAuth(registry, model, state, signal);
    signal?.throwIfAborted();
    const current: StandInProvider | undefined = registry.getProvider(REWRITE_PROVIDER);
    if (current?.[STAND_IN_STATE] !== state || hasOverlay(registry, current)) {
      return "conflict";
    }
    if (!ready) {
      return "unavailable";
    }
    awaitingLookup.add(model);
    setTimeout(() => awaitingLookup.delete(model), 0);
    return undefined;
  }

  return { create, offer };
}

function requestSignal(owner: AbortSignal | undefined, send: AbortSignal | undefined) {
  return owner === undefined || send === undefined || owner === send
    ? (owner ?? send)
    : AbortSignal.any([owner, send]);
}

function standInProvider(state: SharedState): Provider {
  const { awaitingLookup, requests } = state;
  function stream(model: Model<Api>, context: TranscriptContext, options: StreamOptions = {}) {
    const request = requests.get(model);
    awaitingLookup.delete(model);
    if (request?.repeatable === false) {
      requests.delete(model);
    }
    return lazyStream(
      request?.virtual ?? model,
      async () => {
        if (request === undefined) {
          throw new Error("Rewriting failed: This internal model can't be used directly.");
        }
        const { apiKey: _apiKey, env: _env, signal: send, ...safe } = options;
        const signal = requestSignal(request.signal, send);
        signal?.throwIfAborted();
        const {
          target,
          revised,
          options: sent,
        } = await request.prepare(context.messages, {
          ...safe,
          ...(signal === undefined ? null : { signal }),
        });
        signal?.throwIfAborted();
        const upstream = request.registry.streamSimple(
          target,
          {
            messages: outgoingMessages(
              revised.context,
              revised.impact.changed ? undefined : context.messages,
            ),
          },
          sent,
        );
        return (async function* () {
          for await (const event of upstream) {
            recordImpact(event, revised.impact);
            yield event;
          }
        })();
      },
      undefined,
      options.signal,
    );
  }

  const provider: Provider = {
    id: REWRITE_PROVIDER,
    name: "Router",
    auth: { apiKey: { name: "Router", resolve: async () => ({ auth: {}, source: "virtual" }) } },
    getModels: () => [...awaitingLookup],
    filterModels: () => [],
    stream,
    streamSimple: stream,
  };

  return Object.defineProperty(provider, STAND_IN_STATE, { value: state });
}
