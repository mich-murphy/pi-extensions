import { testAsync } from "@hegeldev/hegel";
import { arrays, booleans, sampledFrom, tuples } from "@hegeldev/hegel/generators";
import { describe, expect, test, vi } from "vitest";
import { propertySettings } from "../../../test-support/hegel-settings.ts";
import { nextOnOff, onOffCommand, onOffCompletions } from "../on-off-command.ts";

const completionCommand = onOffCommand({
  name: "demo",
  label: "Demo",
  description: "Choose the demo state",
  enabled: () => true,
  apply: () => ({ note: "", level: "info" }),
});

const on = { value: "on", label: "on" };
const off = { value: "off", label: "off" };

describe("on off command", () => {
  test("the command exposes the caller's description", () => {
    expect(completionCommand.description).toBe("Choose the demo state");
  });

  test.each([
    ["", [on, off]],
    ["o", [on, off]],
    ["of", [off]],
    ["on", [on]],
    ["x", []],
    ["ON", []],
    [" on", []],
  ])("both completion APIs match the raw prefix %j", (prefix, expected) => {
    expect(onOffCompletions(prefix)).toStrictEqual(expected);
    expect(completionCommand.getArgumentCompletions(prefix)).toStrictEqual(expected);
  });

  test.each([
    ["", true, false, 1],
    ["", false, true, 1],
    ["on", true, true, 0],
    ["off", false, false, 0],
    [" on ", false, undefined, 0],
    ["  ", true, undefined, 0],
    ["maybe", false, undefined, 0],
    ["ON", false, undefined, 0],
    ["оff", true, undefined, 0],
    ["on\u200b", true, undefined, 0],
    ["off on", false, undefined, 0],
  ])("parses already-trimmed %j with current state %s", (choice, state, expected, reads) => {
    const current = vi.fn<() => boolean>(() => state);
    expect(nextOnOff(choice, current)).toBe(expected);
    expect(current).toHaveBeenCalledTimes(reads);
  });
});

const choices = ["", "on", "off", "maybe", "ON", "оff", "on\u200b", "off on"] as const;
type Choice = (typeof choices)[number];

const sayOn = ["notify", "Demo is on for this session.", "info"] as const;
const sayOff = ["notify", "Demo is off for this session. Requested: false.", "warning"] as const;
const usage = ["notify", "Usage: /demo [on|off]", "warning"] as const;

function recorder(initial: boolean) {
  let state = initial;
  const events: Array<ReadonlyArray<unknown>> = [];
  const ctx = {
    ui: {
      notify: (text: string, level: string) => {
        events.push(["notify", text, level]);
      },
    },
  };
  const command = onOffCommand({
    name: "demo",
    label: "Demo",
    description: "Choose the demo state",
    enabled: (received) => {
      events.push(["read", received === ctx]);
      return state;
    },
    apply: (next, received) => {
      state = next;
      events.push(["apply", next, received === ctx]);
      return next
        ? { note: "", level: "info" }
        : { note: ` Requested: ${String(state)}.`, level: "warning" };
    },
  });
  return {
    ctx,
    command,
    events,
    state: () => state,
    edit: (next: boolean | undefined) => {
      state = next ?? state;
    },
  };
}

function externalEdit(state: boolean, edit: boolean | undefined): boolean {
  return edit ?? state;
}

const acceptance = {
  on: [["apply", true, true], sayOn],
  off: [["apply", false, true], sayOff],
} as const;

function expectedStep(choice: Choice, before: boolean) {
  if (choice === "") {
    return { state: !before, events: [["read", true], ...acceptance[before ? "off" : "on"]] };
  }
  if (choice === "on" || choice === "off") {
    return { state: choice === "on", events: acceptance[choice] };
  }
  return { state: before, events: [usage] };
}

describe("on off command properties", () => {
  test("bare commands read current state and explicit commands still apply the same value", async () => {
    const demo = recorder(true);
    for (const args of ["  ", "", "off", "off", " on "]) {
      await demo.command.handler(args, demo.ctx);
    }
    demo.edit(false);
    await demo.command.handler("\ufeff\u2003", demo.ctx);
    expect(demo.events).toStrictEqual([
      ["read", true],
      ["apply", false, true],
      sayOff,
      ["read", true],
      ["apply", true, true],
      sayOn,
      ["apply", false, true],
      sayOff,
      ["apply", false, true],
      sayOff,
      ["apply", true, true],
      sayOn,
      ["read", true],
      ["apply", true, true],
      sayOn,
    ]);
    expect(demo.state()).toBe(true);
  });

  test.each(["maybe", "ON", "оff", "on\u200b", "off on"])(
    "invalid input %j warns once and leaves the off state alone",
    async (choice) => {
      const demo = recorder(false);
      await demo.command.handler(`\u00a0${choice}\u2028`, demo.ctx);
      expect(demo.events).toStrictEqual([usage]);
      expect(demo.state()).toBe(false);
    },
  );

  const pad = sampledFrom(["", " \t", "\u00a0\u2028", "\ufeff\u2003"]);
  const steps = arrays(
    tuples(sampledFrom(choices), pad, pad, sampledFrom([undefined, true, false])),
    { minSize: 3, maxSize: 24 },
  );

  test("command traces follow the Boolean state, applying before notifying with the original context", async () => {
    await testAsync(async (tc) => {
      let model = tc.draw(booleans(), "initial");
      const demo = recorder(model);
      for (const [choice, left, right, edit] of tc.draw(steps, "commands")) {
        demo.edit(edit);
        const expected = expectedStep(choice, externalEdit(model, edit));
        model = expected.state;
        await demo.command.handler(`${left}${choice}${right}`, demo.ctx);
        expect({ events: demo.events.splice(0), state: demo.state() }).toStrictEqual(expected);
      }
    }, propertySettings(40));
  });
});
