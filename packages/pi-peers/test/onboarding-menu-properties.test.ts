import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import type { DialogContext } from "../onboarding/dialog.js";
import { actionForm } from "../onboarding/menu/forms.js";
import type { Progress } from "../onboarding/menu/forms.js";
import { MenuModel } from "../onboarding/menu/model.js";
import type { Screen } from "../onboarding/menu/model.js";
import { peersMenu } from "../onboarding/menu/root.js";
import type { ActionKind, RootState } from "../onboarding/menu/root.js";
import { driveRpc } from "../onboarding/menu/rpc.js";
import { setupForm } from "../onboarding/menu/setup-form.js";
import type { SetupFormOptions } from "../onboarding/menu/setup-form.js";
import { defaultChoices } from "../onboarding/plan.js";
import { NO_CHANGES } from "../onboarding/route.js";

const ids = ["setup", "mode", "machineId", "scopeId", "label", "permissions", "review", "apply"];
const texts = ["", "ok-host", "BAD VALUE", "team", "x".repeat(200)];

type Run = { blocked: boolean; events: Array<string>; depths: Array<number> };

function unconsented(events: ReadonlyArray<string>): Array<number> {
  return events.flatMap((event, index) =>
    event === "effect" && events[index - 1] !== "consent:Apply" ? [index] : [],
  );
}

function press(model: MenuModel, tc: TestCase): void {
  const key = tc.draw(integers({ minValue: 0, maxValue: 3 }));

  if (key === 0) {
    model.back();
  } else if (key === 1) {
    model.activate(tc.draw(sampledFrom(ids)));
  } else if (key === 2) {
    model.submit(tc.draw(sampledFrom(texts))).catch(() => undefined);
  } else {
    model.toggle(tc.draw(sampledFrom(["discover", "push"])));
  }
}

function run(tc: TestCase): Run {
  const blocked = tc.draw(booleans());
  const events: Array<string> = [];
  const depths: Array<number> = [];

  const options: SetupFormOptions = {
    draft: {
      choices: defaultChoices("Prop Host"),
      socket: "/private/owned/s",
      socketRequired: false,
      shared: false,
    },
    details: () => "details",
    apply: () => {
      events.push("effect");
    },
  };

  if (blocked) {
    options.blocked = "no source";
  }

  const form = setupForm(options);

  const root: Screen = {
    kind: "list",
    title: "Peers",
    rows: () => [
      { id: "setup", label: "Setup", value: "", activation: { kind: "open", screen: () => form } },
    ],
  };

  const model = new MenuModel(root, { consented: (action) => events.push(`consent:${action}`) });
  const steps = tc.draw(integers({ minValue: 1, maxValue: 40 }));

  for (let index = 0; index < steps && !model.closed; index += 1) {
    press(model, tc);
    depths.push(model.depth);
  }

  return { blocked, events, depths };
}

const routeIds = [
  "status",
  "setup",
  "doctor",
  "reconnect",
  "reset",
  "disable",
  "keep",
  "repair",
  "link",
  "create",
  "apply",
  "review",
];

function existingScreen(blockedRepair: boolean, events: Array<string>) {
  return (progress: Progress) => {
    const effect = (name: string) => () => {
      progress(name, [], async () => {
        events.push(`effect:${name}`);

        return { ok: true, headline: `✓ ${name}`, facts: [] };
      });
    };

    return {
      kind: "list" as const,
      title: "Setup",
      rows: () => [
        {
          id: "keep",
          label: "Keep and reconnect",
          value: "",
          activation: { kind: "consent" as const, action: "Reconnect", run: effect("keep") },
        },
        {
          id: "repair",
          label: "Repair",
          value: "",
          activation: {
            kind: "open" as const,
            screen: () =>
              actionForm({
                title: "Repair",
                details: () => ["details"],
                consent: () => ({
                  label: "Repair installation",
                  action: "Repair",
                  gate: blockedRepair
                    ? { kind: "blocked", reason: "no source" }
                    : { kind: "ready", value: undefined },
                  description: "Repair",
                  run: effect("repair"),
                }),
              }),
          },
        },
        {
          id: "link",
          label: "Link a remote computer",
          value: "",
          activation: {
            kind: "open" as const,
            screen: () => ({
              kind: "list" as const,
              title: "Link",
              rows: () => [
                {
                  id: "listen",
                  label: "Listen here",
                  value: "",
                  activation: {
                    kind: "open" as const,
                    screen: () =>
                      actionForm({
                        title: "Listen here",
                        details: () => ["details"],
                        consent: () => ({
                          label: "Listen here",
                          action: "Apply",
                          gate: { kind: "ready", value: undefined },
                          description: "Listen here",
                          run: effect("create"),
                        }),
                      }),
                  },
                },
              ],
            }),
          },
        },
      ],
    };
  };
}

function runExisting(tc: TestCase) {
  const blockedRepair = tc.draw(booleans());
  const events: Array<string> = [];
  const depths: Array<number> = [];

  const state = (): RootState => ({
    status: { value: "Connected", lines: ["Connected"] },
    doctor: ["✓ ok"],
    setup: {
      value: "Manage",
      description: "View or change the saved setup.",
      configured: true,
      cancelled: () => NO_CHANGES,
      screen: existingScreen(blockedRepair, events),
    },
    resettable: true,
    busy: false,
  });

  const root = (name: string) => async () => {
    events.push(`effect:${name}`);

    return { ok: true, headline: `✓ ${name}`, facts: [] };
  };

  const model = peersMenu(
    {
      state,
      reset: root("reset"),
      reconnect: root("reconnect"),
      started: () => undefined,
      finished: () => undefined,
    },
    { consented: (action) => events.push(`consent:${action}`) },
  );

  const steps = tc.draw(integers({ minValue: 1, maxValue: 40 }));

  for (let index = 0; index < steps && !model.closed; index += 1) {
    walkExisting(model, tc, depths);
  }

  return { blockedRepair, events, depths };
}

function existingActivation(model: MenuModel, tc: TestCase): string {
  const screen = model.top;
  const here = screen.kind === "list" ? screen.rows().map((row) => row.id) : [];
  const preferHere = here.length > 0 && tc.draw(integers({ minValue: 0, maxValue: 3 })) !== 0;

  return tc.draw(sampledFrom(preferHere ? here : routeIds));
}

function walkExisting(model: MenuModel, tc: TestCase, depths: Array<number>): void {
  const want = model.top.kind === "outcome" ? 0 : model.depth - 1;

  if (tc.draw(integers({ minValue: 0, maxValue: 3 })) !== 0) {
    model.activate(existingActivation(model, tc));

    return;
  }

  model.back();
  depths.push(model.closed ? 0 : model.depth - want);
}

function unconsentedAny(events: ReadonlyArray<string>): Array<number> {
  return events.flatMap((event, index) =>
    event.startsWith("effect:") && !(events[index - 1] ?? "").startsWith("consent:") ? [index] : [],
  );
}

describe("peers menu model properties", () => {
  test("existing-state roots: every effect follows its consent, back pops one level, a blocked repair never runs", () => {
    assertHegel(propertySettings(200), (tc) => {
      const { blockedRepair, events, depths } = runExisting(tc);
      expect(unconsentedAny(events)).toStrictEqual([]);
      expect(depths.filter((delta) => delta !== 0)).toStrictEqual([]);
      expect(
        events.filter((event) => event === "effect:repair").length * Number(blockedRepair),
      ).toBe(0);
    });
  });
  test("random keys never run an effect without consent, and depth never goes negative", () => {
    assertHegel(propertySettings(200), (tc) => {
      const { blocked, events, depths } = run(tc);
      expect(depths.filter((depth) => depth < 0)).toStrictEqual([]);
      expect(unconsented(events)).toStrictEqual([]);
      expect(events.length * Number(blocked)).toBe(0);
    });
  });
});

const actions = {
  reset: { row: "Turn off peers", consent: "Disable" },
  reconnect: { row: "Reconnect", consent: "Reconnect" },
} as const;
type MenuAction = keyof typeof actions;
type Reply = DialogContext["ui"]["select"];

function rpc(reply: Reply, signal?: AbortSignal): DialogContext {
  return {
    mode: "rpc",
    hasUI: true,
    signal,
    ui: { select: reply, input: async () => undefined, notify: () => undefined },
  };
}

function consentMenu() {
  const events: Array<string> = [];
  const release = Promise.withResolvers<undefined>();
  let running: { kind: ActionKind; done: Promise<void> } | undefined;
  const work = (kind: MenuAction) => async () => {
    events.push(`start:${kind}`);
    await release.promise;
    return { ok: true, headline: "Saved", facts: [] };
  };
  const busy = () => running !== undefined;
  const open = (kind: MenuAction) =>
    peersMenu(
      {
        state: () => ({
          status: { value: "Connected", lines: [] },
          doctor: [],
          setup: {
            value: "Manage",
            description: "Saved setup",
            configured: true,
            cancelled: () => NO_CHANGES,
          },
          resettable: true,
          busy: busy(),
        }),
        reset: work("reset"),
        reconnect: work("reconnect"),
        started: (startedKind, done) => {
          running = { kind: startedKind, done };
        },
        finished: (_outcome, hidden, finishedKind) => {
          events.push(`finish:${finishedKind}:${String(hidden)}`);
          running = undefined;
        },
        guard: { canAct: () => !busy(), busy: "Another action is running" },
      },
      { consented: (action) => events.push(`consent:${action}`) },
      kind === "reset" ? kind : undefined,
    );
  const finish = () => {
    release.resolve(undefined);
  };
  return { open, events, busy, release: finish, running: () => running };
}

type ConsentMenu = ReturnType<typeof consentMenu>;
const noAnswer = ["cancelled", "invalid answer", "unanswered", "aborted"] as const;

async function refuseReply(menu: ConsentMenu, kind: MenuAction, reason: (typeof noAnswer)[number]) {
  const controller = new AbortController();
  const row = actions[kind].row;
  const replies = {
    cancelled: async () => undefined,
    "invalid answer": async () => `${row} `,
    unanswered: async (timeout: number | undefined) => {
      expect(timeout).toBe(120_000);
      return new Promise<undefined>((resolve) => {
        setTimeout(resolve, timeout);
      });
    },
    aborted: async () => {
      controller.abort();
      return row;
    },
  };
  const command = driveRpc(
    menu.open(kind),
    rpc(async (_title, options, settings) => {
      return options.includes(row) ? replies[reason](settings?.timeout) : undefined;
    }, controller.signal),
  );
  if (reason === "unanswered") {
    await vi.advanceTimersByTimeAsync(120_000);
  }
  await command;
  expect(menu.events).toStrictEqual([]);
  expect(menu.busy()).toBe(false);
}

function holdReply(menu: ConsentMenu, kind: MenuAction) {
  const answer = Promise.withResolvers<string>();
  const shown = Promise.withResolvers<undefined>();
  const row = actions[kind].row;
  let offered = false;
  const command = driveRpc(
    menu.open(kind),
    rpc(async (_title, options) => {
      if (offered || !options.includes(row)) {
        return undefined;
      }
      offered = true;
      shown.resolve(undefined);
      return answer.promise;
    }),
  );
  const accept = () => {
    answer.resolve(row);
  };
  return { shown: shown.promise, command, accept };
}

async function checkMenuOverlap(menu: ConsentMenu, winner: MenuAction, hidden: boolean) {
  const stale = holdReply(menu, winner === "reset" ? "reconnect" : "reset");
  await stale.shown;
  expect(menu.events).toStrictEqual([]);
  const current = menu.open(winner);
  current.activate(winner === "reset" ? "disable" : "reconnect");
  const expected = [`consent:${actions[winner].consent}`, `start:${winner}`];
  expect(menu.events).toStrictEqual(expected);
  const running = menu.running();
  expect(running?.kind).toBe(winner);
  stale.accept();
  await stale.command;
  expect(menu.events).toStrictEqual(expected);
  if (hidden) {
    current.back();
  }
  expect(menu.busy()).toBe(true);
  menu.release();
  await running?.done;
  expect(menu.events).toStrictEqual([...expected, `finish:${winner}:${String(hidden)}`]);
  expect(menu.busy()).toBe(false);
  expect(current.closed).toBe(hidden);
}

const consentReach = [...noAnswer, "hidden", "visible", "reset", "reconnect"] as const;

async function assertConsentTrace(
  tc: TestCase,
  hit: (label: (typeof consentReach)[number]) => void,
) {
  const reason = tc.draw(sampledFrom(noAnswer));
  const winner = tc.draw(sampledFrom(["reset", "reconnect"] as const));
  const hidden = tc.draw(booleans());
  tc.note(`${winner}; ${reason}; hidden progress ${String(hidden)}`);
  const menu = consentMenu();
  try {
    await refuseReply(menu, winner, reason);
    hit(reason);
    await checkMenuOverlap(menu, winner, hidden);
    hit(winner);
    hit(hidden ? "hidden" : "visible");
  } finally {
    menu.release();
  }
}

describe("setup menu choices", () => {
  test("a setup menu records only the accepted current choice while progress owns the action", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    vi.setSystemTime(0);
    try {
      await reachRun(propertySettings(80), consentReach, async (tc, hit) =>
        assertConsentTrace(tc, hit),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
