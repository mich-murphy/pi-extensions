import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { testKeybindings, testTheme, testTui } from "../../../test-support/pi-tui";
import { MenuModel } from "../onboarding/menu/model.js";
import { runWithProgress } from "../onboarding/menu/progress.js";
import type { Outcome } from "../onboarding/menu/progress.js";
import { runMenu } from "../onboarding/menu/run.js";

type View = Component & { dispose?: () => void };

const OUTCOME: Outcome = {
  ok: false,
  headline: "✗ Apply refused",
  facts: [],
  technical: ["Fixture diagnostic"],
};

async function pendingApply() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const signal = new AbortController();
  const completion = Promise.withResolvers<Outcome>();
  const shown = Promise.withResolvers<View>();
  const report = vi.fn<(outcome: Outcome, hidden: boolean) => void>();
  const doneCalls = vi.fn<() => void>();
  const tui = testTui();
  const render = vi.spyOn(tui, "requestRender").mockImplementation(() => undefined);
  const model = new MenuModel({ kind: "list", title: "Fixture", rows: () => [] });
  const custom: ExtensionContext["ui"]["custom"] = async <T>(
    factory: (
      tui: ReturnType<typeof testTui>,
      theme: ReturnType<typeof testTheme>,
      keys: ReturnType<typeof testKeybindings>,
      done: (result: T) => void,
    ) => View | Promise<View>,
  ) => {
    const result = Promise.withResolvers<T>();
    const view = await factory(tui, testTheme(), testKeybindings(), (value) => {
      doneCalls();
      view.dispose?.();
      result.resolve(value);
    });
    shown.resolve(view);
    return result.promise;
  };
  const command = runMenu(
    {
      mode: "tui",
      hasUI: true,
      signal: signal.signal,
      ui: {
        custom,
        select: async () => undefined,
        input: async () => undefined,
        notify: () => undefined,
      },
    },
    model,
  );
  const view = await shown.promise;
  const progress = runWithProgress(model, "Applying", [], async () => completion.promise, report);
  expect(model.top.kind).toBe("progress");
  expect(vi.getTimerCount()).toBe(1);
  render.mockClear();
  vi.advanceTimersByTime(1000);
  expect(render).toHaveBeenCalledOnce();

  return {
    view,
    render,
    report,
    doneCalls,
    command,
    listeners: () => getEventListeners(signal.signal, "abort").length,
    finish: async () => {
      completion.resolve(OUTCOME);
      await progress;
    },
  };
}

describe("Peers progress view disposal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  test("Escape releases the view but still reports a hidden failure with its details", async () => {
    const apply = await pendingApply();
    apply.view.handleInput?.("\u001b");
    await apply.command;
    expect(apply.doneCalls).toHaveBeenCalledTimes(1);
    expect(apply.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    apply.render.mockClear();

    await apply.finish();
    expect(apply.report).toHaveBeenCalledExactlyOnceWith(OUTCOME, true);
    expect(apply.render).not.toHaveBeenCalled();
  });

  test("external disposal releases the command without invoking host done or reporting stale completion", async () => {
    const apply = await pendingApply();
    const ended = vi.fn<() => void>();
    void apply.command.then(ended);
    apply.render.mockClear();
    apply.view.dispose?.();
    apply.view.dispose?.();
    await setImmediate();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(apply.listeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    apply.view.handleInput?.("\u001b");
    await apply.finish();
    expect(apply.doneCalls).not.toHaveBeenCalled();
    expect(apply.report).not.toHaveBeenCalled();
    expect(apply.render).not.toHaveBeenCalled();
  });
});
