import { setTimeout as delay } from "node:timers/promises";
import type { Provider } from "@earendil-works/pi-ai";
import type { MockInstance } from "vitest";
import { assert, describe, expect, test, vi } from "vitest";
import { ModelConfig } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js";
import { REWRITE_PROVIDER } from "../contract.ts";
import { fixture, staticModel, user } from "./router-fixture.ts";

type Resolve = NonNullable<Provider["auth"]["apiKey"]>["resolve"];

async function setup() {
  const f = await fixture();
  await f.save({
    ...staticModel,
    rewrite_rules: [{ kind: "builtin", rule_id: "compact_git_diff" }],
  });
  await f.runtime.refresh({ allowNetwork: false });
  const fallback = vi.spyOn(f.registry, "refresh");
  const check = vi.spyOn(f.registry, "hasConfiguredAuth");
  const pass = vi.spyOn(f.runtime, "refresh");
  const registerNative = f.runtime.registerNativeProvider.bind(f.runtime);

  async function interceptAuth(configure: (spy: MockInstance<Resolve>, resolve: Resolve) => void) {
    const response = Promise.withResolvers<{ spy: MockInstance<Resolve>; resolve: Resolve }>();
    vi.spyOn(f.runtime, "registerNativeProvider").mockImplementationOnce((provider) => {
      const apiKey = provider.auth.apiKey;
      assert(apiKey !== undefined);
      const resolve = apiKey.resolve.bind(apiKey);
      const spy = vi.spyOn(apiKey, "resolve");
      configure(spy, resolve);
      registerNative(provider);
      response.resolve({ spy, resolve });
    });
    return response.promise;
  }

  return { ...f, fallback, check, pass, interceptAuth };
}

const input = [user("secret marker")];
const failure = "Pi is not ready to send rewritten requests";
const ready = { answer: { provider: "small", model: "one", stopReason: "stop" } };

async function start<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

const scoped = [REWRITE_PROVIDER];
const full = undefined;

function calls(f: Awaited<ReturnType<typeof setup>>) {
  return f.fallback.mock.calls.map(([options]) => options?.providers);
}

function addProvider(f: Awaited<ReturnType<typeof setup>>, id: string, wait: () => Promise<void>) {
  const small = f.registry.getProvider("small");
  const model = f.registry.find("small", "one");
  assert(small !== undefined);
  assert(model !== undefined);
  f.runtime.registerNativeProvider({
    ...small,
    id,
    auth: {
      apiKey: {
        name: id,
        resolve: async () => {
          await wait();
          return { auth: {}, source: "probe" };
        },
      },
    },
    getModels: () => [{ ...model, provider: id }],
  });
}

async function withSlowAuth(ms: number) {
  const f = await setup();
  addProvider(f, "slow", async () => delay(ms));
  return f;
}

function holdScopedConfig(f: Awaited<ReturnType<typeof setup>>) {
  const release = Promise.withResolvers<undefined>();
  const load = ModelConfig.load.bind(ModelConfig);
  f.fallback.mockImplementationOnce(async (options) => {
    vi.spyOn(ModelConfig, "load").mockImplementationOnce(async (path) => {
      await release.promise;
      return load(path);
    });
    return f.runtime.refresh(options);
  });
  return release;
}

async function expectScopeExpired(f: Awaited<ReturnType<typeof setup>>) {
  const signal = f.fallback.mock.calls[0]?.[0]?.signal;
  assert(signal !== undefined);
  await vi.waitFor(() => {
    expect(signal.aborted).toBe(true);
  });
}

async function expectLateProvider(f: Awaited<ReturnType<typeof setup>>) {
  await vi.waitFor(() => {
    expect(f.registry.getProviderAuthStatus("late").configured).toBe(true);
    expect(f.registry.getAvailable().map(({ provider }) => provider)).toContain("late");
  });
}

describe("stand-in auth publication", () => {
  test.each([150, 400])(
    "waits for a slow %i ms auth check without superseding the registration pass",
    async (ms) => {
      const f = await withSlowAuth(ms);
      const outcomes = [
        await start(f.send([user("first")])),
        await start(f.send([user("second")])),
        await start(f.send([user("third")])),
        await start(f.send([user("fourth")])),
      ];
      expect(outcomes).toMatchObject(Array.from({ length: 4 }, () => ({ value: ready })));
      expect(f.fallback).not.toHaveBeenCalled();
      expect(f.registry.getProviderAuthStatus("slow").configured).toBe(true);
    },
  );

  test("a refresh outlives the first request's deadline and readies the next request", async () => {
    const f = await setup();
    const release = Promise.withResolvers<undefined>();
    const hook = f.interceptAuth((spy, resolve) => {
      const wait: Resolve = async (options) => {
        await release.promise;
        return resolve(options);
      };
      spy.mockImplementationOnce(wait).mockImplementationOnce(wait);
      spy.mockImplementation(wait);
    });
    const sending = start(f.send(input));
    await hook;
    await expect(sending).resolves.toMatchObject({
      error: { message: expect.stringContaining(failure) as unknown },
    });
    expect(calls(f)).toStrictEqual([scoped]);
    const signal = f.fallback.mock.calls[0]?.[0]?.signal;
    assert(signal !== undefined);
    expect(signal.aborted).toBe(false);
    release.resolve(undefined);
    await expect(f.send([user("second")])).resolves.toMatchObject(ready);
    await expect(f.send([user("third")])).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full]);
  }, 8000);

  test("rewritten requests do not wait for an unrelated blocked auth check", async () => {
    const f = await setup();
    const release = Promise.withResolvers<undefined>();
    const snapshot = () => [
      f.registry.getProviderAuthStatus("small").configured,
      f.registry.getAvailable().some(({ provider }) => provider === "small"),
    ];
    const observed = new Set([JSON.stringify(snapshot())]);
    const timer = setInterval(() => observed.add(JSON.stringify(snapshot())), 2);
    addProvider(f, "slow", async () => release.promise);
    try {
      const first = await f.send([user("first")]);
      const second = await f.send([user("second")]);
      const third = await f.send([user("third")]);
      const fourth = await f.send([user("fourth")]);
      expect([first, second, third, fourth]).toMatchObject(Array.from({ length: 4 }, () => ready));
      expect(calls(f)).toStrictEqual([scoped, full]);
      expect(f.registry.getProviderAuthStatus("slow").configured).toBe(false);
    } finally {
      release.resolve(undefined);
      try {
        await vi.waitFor(() => {
          expect(f.registry.getProviderAuthStatus("slow").configured).toBe(true);
        });
      } finally {
        clearInterval(timer);
      }
    }
    observed.add(JSON.stringify(snapshot()));
    expect(observed).toStrictEqual(new Set(["[true,true]"]));
    expect(f.registry.getAvailable().map(({ provider }) => provider)).toContain("slow");
  });

  test.each(["user", "direct"] as const)(
    "cancels a %s request while an unrelated refresh is stuck",
    async (reason) => {
      const f = await setup();
      const never = Promise.withResolvers<Awaited<ReturnType<typeof f.registry.refresh>>>();
      f.fallback.mockReturnValue(never.promise);
      const owner = new AbortController();
      void f.interceptAuth((auth) => {
        auth.mockReturnValue(Promise.withResolvers<Awaited<ReturnType<Resolve>>>().promise);
      });
      const asked = start(f.ask(input, { reason, signal: owner.signal }));
      await vi.waitFor(
        () => {
          expect(calls(f)).toStrictEqual([scoped]);
        },
        { interval: 1 },
      );
      const cancelled = new Error("cancelled during refresh");
      owner.abort(cancelled);
      await expect(asked).resolves.toStrictEqual({ error: cancelled });
      const refreshSignal = f.fallback.mock.calls[0]?.[0]?.signal;
      expect(refreshSignal?.aborted).toBe(false);
      expect(f.streamUpstream).not.toHaveBeenCalled();
      never.resolve({ aborted: false, errors: new Map() });
      await vi.waitFor(() => {
        expect(calls(f)).toStrictEqual([scoped, scoped, full]);
      });
      expect(f.fallback.mock.calls[2]?.[0]).toStrictEqual({ allowNetwork: false });
    },
  );

  test("checks published auth rather than trusting a normally completed refresh", async () => {
    const f = await setup();
    void f.interceptAuth((auth) => {
      auth.mockResolvedValue(undefined);
    });
    const asked = start(f.ask(input));
    const outcome = await asked;
    expect(outcome.error).toMatchObject({ message: expect.stringContaining(failure) as unknown });
    expect(calls(f)).toStrictEqual([scoped, scoped, full]);
    expect(f.streamUpstream).not.toHaveBeenCalled();
  });

  test("two requests share the fallback and the other still sends after one cancels", async () => {
    const f = await setup();
    const gate = Promise.withResolvers<undefined>();
    const refresh = f.runtime.refresh.bind(f.runtime);
    f.fallback.mockImplementationOnce(async (options) => {
      await gate.promise;
      return refresh(options);
    });
    const owner = new AbortController();
    const hook = f.interceptAuth((auth) => {
      auth.mockResolvedValue(undefined);
    });
    const first = start(f.ask(input, { signal: owner.signal }));
    const { spy, resolve } = await hook;
    const other = f.send(input);
    await vi.waitFor(
      () => {
        expect(calls(f)).toStrictEqual([scoped]);
      },
      { interval: 1 },
    );
    owner.abort(new Error("first cancelled"));
    await expect(first).resolves.toStrictEqual({
      error: expect.objectContaining({ message: "first cancelled" }) as unknown,
    });
    spy.mockImplementation(resolve);
    gate.resolve(undefined);
    await expect(other).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full]);
    expect(f.streamUpstream).toHaveBeenCalledTimes(1);
  });

  test("recovers when a scoped Pi refresh discards the registration pass", async () => {
    const f = await setup();
    const release = Promise.withResolvers<undefined>();
    const hook = f.interceptAuth((spy, resolve) => {
      const wait: Resolve = async (options) => {
        await release.promise;
        return resolve(options);
      };
      spy.mockImplementationOnce(wait).mockImplementationOnce(wait);
    });
    const sending = f.send(input);
    const { spy } = await hook;
    await vi.waitFor(
      () => {
        expect(spy).toHaveBeenCalledTimes(2);
      },
      { interval: 1 },
    );
    await f.runtime.refresh({ providers: ["small"], allowNetwork: false });
    release.resolve(undefined);
    await expect(sending).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full]);
    expect(f.registry.getProviderAuthStatus("small").configured).toBe(true);
    expect(f.registry.getAvailable()).toContainEqual(f.registry.find("small", "one"));
  });

  test("recovers from a rejected availability check during registration", async () => {
    const f = await setup();
    void f.interceptAuth((spy) => {
      spy
        .mockRejectedValueOnce(new Error("configured check failed"))
        .mockRejectedValueOnce(new Error("configured check failed"));
    });
    const sending = f.send(input);
    await expect(sending).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full]);
  });

  test("does not keep a rejected or never-settling fallback across deadlines", async () => {
    const f = await setup();
    const never = Promise.withResolvers<Awaited<ReturnType<typeof f.registry.refresh>>>().promise;
    const refresh = f.runtime.refresh.bind(f.runtime);
    f.fallback
      .mockRejectedValueOnce(new Error("catalog read failed"))
      .mockImplementationOnce(refresh)
      .mockReturnValueOnce(never);
    const hook = f.interceptAuth((auth) => {
      auth.mockResolvedValue(undefined);
    });
    const first = start(f.ask(input));
    const { spy, resolve } = await hook;
    await expect(first).resolves.toMatchObject({
      error: { message: expect.stringContaining(failure) as unknown },
    });
    expect(calls(f)).toStrictEqual([scoped, full]);
    await expect(f.ask(input)).rejects.toThrow(failure);
    expect(calls(f)).toStrictEqual([scoped, full, scoped]);
    const signal = f.fallback.mock.calls[2]?.[0]?.signal;
    assert(signal !== undefined);
    await vi.waitFor(() => {
      expect(signal.aborted).toBe(true);
      expect(calls(f)).toStrictEqual([scoped, full, scoped]);
    });
    spy.mockImplementation(resolve);
    await expect(f.send(input)).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full, scoped, scoped, full]);
  }, 12_000);

  test.each([
    [
      "rejected",
      async () => {
        throw new Error("scoped refresh rejected");
      },
    ],
    ["aborted", async () => ({ aborted: true, errors: new Map() })],
  ] as const)("a scoped refresh that is %s still starts a full refresh", async (_mode, finish) => {
    const f = await setup();
    const refreshed = Promise.withResolvers<Awaited<ReturnType<typeof f.registry.refresh>>>();
    const refresh = f.runtime.refresh.bind(f.runtime);
    f.fallback.mockImplementationOnce(finish).mockImplementationOnce(async (options) => {
      const outcome = await refresh(options);
      refreshed.resolve(outcome);
      return outcome;
    });
    const release = Promise.withResolvers<undefined>();
    const hook = f.interceptAuth((spy, resolve) => {
      const wait: Resolve = async (options) => {
        await release.promise;
        return resolve(options);
      };
      spy.mockImplementationOnce(wait).mockImplementationOnce(wait);
    });
    const sending = start(f.send(input));
    try {
      await hook;
      await vi.waitFor(() => {
        expect(calls(f)).toStrictEqual([scoped, full]);
      });
      expect(f.fallback.mock.calls[1]?.[0]).toStrictEqual({ allowNetwork: false });
      await expect(refreshed.promise).resolves.toStrictEqual({ aborted: false, errors: new Map() });
      await expect(sending).resolves.toMatchObject({ value: ready });
    } finally {
      release.resolve(undefined);
    }
  });

  test("waits through a superseding registration and publishes the other provider's auth", async () => {
    const f = await setup();
    const release = Promise.withResolvers<undefined>();
    const newer = Promise.withResolvers<undefined>();
    const hook = f.interceptAuth((spy, resolve) => {
      spy.mockImplementation(async (options) => {
        await newer.promise;
        return resolve(options);
      });
      const first: Resolve = async (options) => {
        await release.promise;
        return resolve(options);
      };
      spy.mockImplementationOnce(first).mockImplementationOnce(first);
    });
    const sending = f.send(input);
    const { spy } = await hook;
    await vi.waitFor(
      () => {
        expect(spy).toHaveBeenCalledTimes(2);
      },
      { interval: 1 },
    );
    addProvider(f, "other", async () => delay(150));
    await vi.waitFor(
      () => {
        expect(spy.mock.calls.length).toBeGreaterThanOrEqual(4);
      },
      { interval: 1 },
    );
    release.resolve(undefined);
    const registration = f.pass.mock.results[0];
    assert(registration !== undefined);
    await registration.value;
    expect(f.registry.getProviderAuthStatus(REWRITE_PROVIDER).configured).toBe(false);
    await vi.waitFor(
      () => {
        expect(calls(f)).toStrictEqual([scoped]);
      },
      { interval: 1 },
    );
    newer.resolve(undefined);
    await expect(sending).resolves.toMatchObject(ready);
    expect(calls(f)).toStrictEqual([scoped, full]);
    await vi.waitFor(() => {
      expect(f.registry.getProviderAuthStatus("other").configured).toBe(true);
      expect(f.registry.getAvailable().map(({ provider }) => provider)).toContain("other");
    });
  });

  test("retries a scoped fallback superseded by a later full Pi pass", async () => {
    const f = await setup();
    const release = Promise.withResolvers<undefined>();
    const blocked = Promise.withResolvers<undefined>();
    const hook = f.interceptAuth((spy, resolve) => {
      const wait: Resolve = async (options) => {
        await release.promise;
        return resolve(options);
      };
      spy
        .mockImplementationOnce(wait)
        .mockImplementationOnce(wait)
        .mockImplementationOnce(wait)
        .mockImplementationOnce(wait);
    });
    const sending = start(f.send(input));
    const { spy } = await hook;
    await vi.waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(4);
    });
    addProvider(f, "other", async () => blocked.promise);
    try {
      await vi.waitFor(() => {
        expect(spy).toHaveBeenCalledTimes(6);
      });
      release.resolve(undefined);
      await expect(sending).resolves.toMatchObject({ value: ready });
      expect(calls(f)).toStrictEqual([scoped, scoped, full]);
      expect(f.registry.getProviderAuthStatus("other").configured).toBe(false);
    } finally {
      release.resolve(undefined);
      blocked.resolve(undefined);
    }
    await vi.waitFor(() => {
      expect(f.registry.getProviderAuthStatus("other").configured).toBe(true);
    });
  });

  test("follows an expired scoped refresh only after it actually settles", async () => {
    const f = await setup();
    const config = holdScopedConfig(f);
    const late = Promise.withResolvers<undefined>();
    addProvider(f, "late", async () => late.promise);
    try {
      await expect(f.send(input)).rejects.toThrow(failure);
      await expectScopeExpired(f);
      expect(calls(f)).toStrictEqual([scoped]);
      config.resolve(undefined);
      await expect(f.fallback.mock.results[0]?.value).resolves.toMatchObject({ aborted: true });
    } finally {
      config.resolve(undefined);
      late.resolve(undefined);
    }
    await expectLateProvider(f);
    expect(calls(f)).toStrictEqual([scoped, full]);
  });

  test("a scoped call settling in a later epoch gets its own follow-up", async () => {
    const f = await setup();
    const config = holdScopedConfig(f);
    const late = Promise.withResolvers<undefined>();
    const checkLate = vi.fn<() => Promise<void>>(async () => late.promise);
    addProvider(f, "late", checkLate);
    try {
      await expect(f.send(input)).rejects.toThrow(failure);
      await expectScopeExpired(f);
      await expect(f.send([user("second epoch")])).resolves.toMatchObject(ready);
      await vi.waitFor(() => {
        expect(checkLate).toHaveBeenCalledTimes(6);
      });
      expect(calls(f)).toStrictEqual([scoped, scoped, full]);
      config.resolve(undefined);
      await expect(f.fallback.mock.results[0]?.value).resolves.toMatchObject({ aborted: true });
    } finally {
      config.resolve(undefined);
      late.resolve(undefined);
    }
    await expectLateProvider(f);
    expect(calls(f)).toStrictEqual([scoped, scoped, full, full]);
  }, 8000);
});
