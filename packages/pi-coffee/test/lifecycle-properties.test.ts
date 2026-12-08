import assert from "node:assert/strict";
import { Hegel } from "@hegeldev/hegel";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, booleans, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings } from "../../../test-support/hegel-settings";
import { CaffeinateProcessError, registerCoffee } from "../coffee-lifecycle";
import type { CaffeinateNotice } from "../coffee-lifecycle";
import { fakeClock, fakePi } from "./fake-pi";

const ACTIONS = [
  "start",
  "settleIdle",
  "settleBusy",
  "shutdown",
  "exitCurrent",
  "failCurrent",
  "lateExit",
  "lateFail",
] as const;

type Action = (typeof ACTIONS)[number];

class Child {
  stopped = false;
  stops = 0;
  ended = false;
  private listener: ((end: CaffeinateNotice) => void) | undefined;
  onNotice(listener: (end: CaffeinateNotice) => void): void {
    this.listener = listener;
  }
  stop(): void {
    this.stopped = true;
    this.stops += 1;
  }
  get live(): boolean {
    return !this.stopped && !this.ended;
  }
  exit(): void {
    this.ended = true;
    this.listener?.({ _tag: "exited", code: 1, signal: null });
  }
  stopError(code: string): void {
    this.listener?.({ _tag: "failed", error: new CaffeinateProcessError("stop", code, null) });
  }
  fail(): void {
    this.ended = true;
    const cause = new Error("boom");
    this.listener?.({ _tag: "failed", error: new CaffeinateProcessError("start", "EPERM", cause) });
  }
}

type Model = {
  heldChildIndex: number | undefined;
  closed: boolean;
  budget: number;
  spawns: number;
  notes: number;
};

function setup(hasUI = true) {
  const pi = fakePi(hasUI);
  const clock = fakeClock();
  const children: Array<Child> = [];
  registerCoffee(pi.pi, {
    platform: "darwin",
    processIdCaffeinateExitsWith: 1,
    every: clock.every,
    spawnCaffeinate: () => {
      const child = new Child();
      children.push(child);

      return child;
    },
  });

  return { pi, children, clock };
}

function spawn(model: Model, budget: number): void {
  model.heldChildIndex = model.spawns;
  model.spawns += 1;
  model.budget = budget;
}

function stepModel(model: Model, action: Action): void {
  if (action === "start") {
    startModel(model);
  } else if (action === "settleIdle" || action === "shutdown") {
    model.heldChildIndex = undefined;
    model.closed ||= action === "shutdown";
  } else if (action === "exitCurrent" || action === "failCurrent") {
    exitModel(model, action);
  }
}

function startModel(model: Model): void {
  if (!model.closed && model.heldChildIndex === undefined) {
    spawn(model, 1);
  }
}

function exitModel(model: Model, action: "exitCurrent" | "failCurrent"): void {
  if (model.heldChildIndex === undefined) {
    return;
  }

  model.heldChildIndex = undefined;
  model.notes += 1;

  if (action === "exitCurrent" && model.budget > 0) {
    spawn(model, model.budget - 1);
  }
}

function targets(env: ReturnType<typeof setup>, model: Model, pick: number) {
  const current =
    model.heldChildIndex === undefined ? undefined : env.children[model.heldChildIndex];

  const released = env.children.filter((child) => child !== current);

  return { current, late: released[pick % Math.max(released.length, 1)] };
}

function apply(
  action: Action,
  pi: ReturnType<typeof setup>["pi"],
  { current, late }: ReturnType<typeof targets>,
): void {
  const run: Record<Action, () => void> = {
    start: () => {
      pi.setIdle(false);
      void pi.emit("agent_start");
    },
    settleIdle: () => {
      pi.setIdle(true);
      void pi.emit("agent_settled");
    },
    settleBusy: () => {
      pi.setIdle(false);
      void pi.emit("agent_settled");
    },
    shutdown: () => void pi.emit("session_shutdown"),
    exitCurrent: () => current?.exit(),
    failCurrent: () => current?.fail(),
    lateExit: () => late?.exit(),
    lateFail: () => late?.fail(),
  };

  run[action]();
}

function assertLifecycle(actions: ReadonlyArray<{ action: Action; pick: number }>): void {
  const env = setup();
  const model: Model = { heldChildIndex: undefined, closed: false, budget: 0, spawns: 0, notes: 0 };

  for (const { action, pick } of actions) {
    const before = model.notes;
    const target = targets(env, model, pick);
    stepModel(model, action);
    apply(action, env.pi, target);
    assert.equal(env.children.length, model.spawns, `spawns after ${action}`);
    assert.equal(env.pi.notifications.length, model.notes, `notifications after ${action}`);
    assert.ok(model.notes >= before);
    const live = env.children.filter((child) => child.live);
    assert.ok(live.length <= 1, "at most one live child");
    assert.equal(env.clock.active.size, live.length, "only a live hold has an idle check");

    const heldChild =
      model.heldChildIndex === undefined ? undefined : env.children[model.heldChildIndex];

    assert.deepEqual(
      live,
      heldChild?.live === true ? [heldChild] : [],
      "live child is the held one",
    );

    if (action === "shutdown" || action === "settleIdle") {
      assert.equal(live.length, 0, "no live child after release");
    }
  }
}

describe("coffee lifecycle properties", () => {
  test("random event sequences match the held-child model", () => {
    new Hegel((tc) => {
      const actions = tc.draw(
        arrays(
          record({
            action: sampledFrom([...ACTIONS]),
            pick: integers({ minValue: 0, maxValue: 20 }),
          }),
          { maxSize: 40 },
        ),
      );

      assertLifecycle(actions);
    })
      .settings(propertySettings())
      .runSync();
  });
});

const CONTROL_ACTIONS = [
  "start",
  "compact",
  "idle",
  "busy",
  "settle",
  "tick",
  "off",
  "on",
  "toggle",
  "lateExit",
] as const;
type ControlAction = (typeof CONTROL_ACTIONS)[number];

type ControlModel = {
  enabled: boolean;
  idle: boolean;
  held: number | undefined;
  children: Array<"held" | "off" | "settled" | "exited">;
};

function controlModel(): ControlModel {
  return { enabled: true, idle: true, held: undefined, children: [] };
}

function acquireControl(model: ControlModel): void {
  model.held ??= model.children.push("held") - 1;
}

function releaseControl(model: ControlModel, reason: "off" | "settled"): void {
  if (model.held !== undefined) {
    model.children[model.held] = reason;
    model.held = undefined;
  }
}

async function commandControl(
  model: ControlModel,
  pi: ReturnType<typeof fakePi>,
  command: "off" | "on" | "toggle",
): Promise<void> {
  model.enabled = command === "toggle" ? !model.enabled : command === "on";
  if (!model.enabled) {
    releaseControl(model, "off");
  } else if (!model.idle) {
    acquireControl(model);
  }
  await pi.command(command === "toggle" ? "" : command);
}

function lateControlExit(model: ControlModel, children: Array<Child>): void {
  const child = model.children.indexOf("off");
  if (child >= 0) {
    model.children[child] = "exited";
    children[child]?.exit();
  }
}

async function beginWork(
  model: ControlModel,
  pi: ReturnType<typeof fakePi>,
  event: "agent_start" | "session_before_compact",
): Promise<void> {
  model.idle = false;
  pi.setIdle(false);
  if (model.enabled) {
    acquireControl(model);
  }
  await pi.emit(event);
}

async function controlStep(
  model: ControlModel,
  { pi, children, clock }: ReturnType<typeof setup>,
  action: ControlAction,
): Promise<void> {
  const actions: Record<ControlAction, () => void | Promise<void>> = {
    start: async () => beginWork(model, pi, "agent_start"),
    compact: async () => beginWork(model, pi, "session_before_compact"),
    idle: () => {
      model.idle = true;
      pi.setIdle(true);
    },
    busy: () => {
      model.idle = false;
      pi.setIdle(false);
    },
    settle: async () => {
      if (model.idle) {
        releaseControl(model, "settled");
      }
      await pi.emit("agent_settled");
    },
    tick: () => {
      if (model.idle) {
        releaseControl(model, "settled");
      }
      clock.tick();
    },
    on: async () => commandControl(model, pi, "on"),
    off: async () => commandControl(model, pi, "off"),
    toggle: async () => commandControl(model, pi, "toggle"),
    lateExit: () => {
      lateControlExit(model, children);
    },
  };
  await actions[action]();
}

const CONTROL_REACH = [
  "off-held-then-late-exit",
  "off-at-start",
  "on-busy",
  "on-idle",
  "off-idle-before-settle",
  "other-runtime-still-held",
  "compact-acquires",
  "compact-reuses-hold",
  "compact-disabled",
  "idle-tick-releases",
  "busy-tick-keeps-hold",
] as const;
type ControlLabel = (typeof CONTROL_REACH)[number];

function markControl(
  model: ControlModel,
  other: ControlModel,
  action: ControlAction,
  hit: (label: ControlLabel) => void,
): void {
  markCommand(model, other, action, hit);
  markWork(model, action, hit);
  if (action === "start" && !model.enabled) {
    hit("off-at-start");
  }
  if (action === "lateExit" && model.children.includes("off")) {
    hit("off-held-then-late-exit");
  }
}

function markWork(model: ControlModel, action: ControlAction, hit: Hit<ControlLabel>): void {
  if (action === "compact") {
    if (model.enabled) {
      hit(model.held === undefined ? "compact-acquires" : "compact-reuses-hold");
    } else {
      hit("compact-disabled");
    }
  }
  if (action === "tick" && model.held !== undefined) {
    hit(model.idle ? "idle-tick-releases" : "busy-tick-keeps-hold");
  }
}

function markCommand(
  model: ControlModel,
  other: ControlModel,
  action: ControlAction,
  hit: Hit<ControlLabel>,
): void {
  const toggled = model.enabled ? "off" : "on";
  const command = action === "toggle" ? toggled : action;
  if (command === "on" && !model.enabled) {
    hit(model.idle ? "on-idle" : "on-busy");
  }
  if (command === "off" && model.held !== undefined) {
    markOff(model, other, hit);
  }
}

function markOff(model: ControlModel, other: ControlModel, hit: Hit<ControlLabel>): void {
  if (model.idle) {
    hit("off-idle-before-settle");
  }
  if (other.held !== undefined) {
    hit("other-runtime-still-held");
  }
}

function assertControl(model: ControlModel, env: ReturnType<typeof setup>): void {
  assert.deepEqual(
    env.children.map(({ stops }) => stops),
    model.children.map((state) => Number(state !== "held")),
  );
  assert.deepEqual(
    env.children.flatMap((child, index) => (child.live ? [index] : [])),
    model.held === undefined ? [] : [model.held],
  );
  assert.equal(env.clock.active.size, Number(model.held !== undefined));
  assert.ok(env.pi.notifications.every(({ level }) => level === "info"));
}

async function assertControlTrace(tc: TestCase, hit: Hit<ControlLabel>): Promise<void> {
  const steps = tc.draw(
    arrays(record({ actor: booleans(), action: sampledFrom([...CONTROL_ACTIONS]) }), {
      minSize: 5,
      maxSize: 35,
    }),
  );
  const first = { model: controlModel(), env: setup() };
  const second = { model: controlModel(), env: setup() };
  for (const step of steps) {
    const [active, other] = step.actor ? [first, second] : [second, first];
    tc.note(`${step.actor ? "first" : "second"}: ${step.action}`);
    markControl(active.model, other.model, step.action, hit);
    await controlStep(active.model, active.env, step.action);
    assertControl(active.model, active.env);
    assertControl(other.model, other.env);
  }
}

describe("Coffee command ownership", () => {
  test("CF02 interleaved Coffee commands match independent session ownership models", async () => {
    await reachRun(propertySettings(), CONTROL_REACH, async (tc, hit) =>
      assertControlTrace(tc, hit),
    );
  });
});

const FAULT_REACH = [
  "late-stop-error-before-successor",
  "late-stop-error-after-successor",
  "new-run-after-start-error",
  "headless",
] as const;

async function assertFaultTrace(
  tc: TestCase,
  hit: Hit<(typeof FAULT_REACH)[number]>,
): Promise<void> {
  const hasUI = tc.draw(booleans());
  const afterSuccessor = tc.draw(booleans());
  const code = tc.draw(sampledFrom(["EPERM", "EACCES", "ESRCH"]));
  const repeats = tc.draw(integers({ minValue: 1, maxValue: 4 }));
  tc.note(`stop ${code} x${repeats}; successor=${String(afterSuccessor)}; UI=${String(hasUI)}`);
  const { pi, children } = setup(hasUI);
  await pi.emit("agent_start");
  children[0]?.fail();
  assert.equal(children.length, 1, "a failed start must not restart");
  assert.deepEqual(
    pi.notifications.map(({ level }) => level),
    hasUI ? ["error"] : [],
  );
  await pi.emit("agent_start");
  hit("new-run-after-start-error");
  const released = children[1];
  assert.ok(released !== undefined);
  await pi.emit("agent_settled");
  assert.equal(released.stops, 1);
  if (afterSuccessor) {
    await pi.emit("agent_start");
  }
  hit(afterSuccessor ? "late-stop-error-after-successor" : "late-stop-error-before-successor");
  const before = children.length;
  for (let index = 0; index < repeats; index += 1) {
    released.stopError(code);
  }
  released.exit();
  assert.equal(children.length, before, "late notices must not spawn");
  await pi.emit("agent_start");
  assert.equal(children.length, 3, "the successor must still be held");
  await pi.emit("agent_settled");
  assert.equal(children[2]?.stops, 1);
  if (!hasUI) {
    assert.deepEqual(pi.notifications, []);
    hit("headless");
  }
}

describe("Coffee child faults", () => {
  test("CF04 released stop errors cannot restart a child or displace its successor", async () => {
    await reachRun(propertySettings(), FAULT_REACH, async (tc, hit) => assertFaultTrace(tc, hit));
  });
});
