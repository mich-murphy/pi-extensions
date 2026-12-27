import { describe, expect, test } from "vitest";
import { onOffCommand } from "../on-off-command";
import type { OnOffContext } from "../on-off-command";

type Outcome = { readonly note: string; readonly level: "info" | "warning" };
type Notice = readonly [string, "info" | "warning"];

function harness(outcome: (enabled: boolean) => Outcome = () => ({ note: "", level: "info" })) {
  const notices: Array<Notice> = [];
  const applied: Array<boolean> = [];
  let state = true;

  const command = onOffCommand<OnOffContext>({
    name: "demo",
    label: "Demo",
    description: "Turn demo on or off",
    enabled: () => state,
    apply: (enabled) => {
      state = enabled;
      applied.push(enabled);

      return outcome(enabled);
    },
  });

  const ctx = {
    ui: { notify: (message: string, type: "info" | "warning") => notices.push([message, type]) },
  };

  return { command, notices, applied, run: async (args: string) => command.handler(args, ctx) };
}

describe("onOffCommand", () => {
  test("completes on and off by prefix", () => {
    const { command } = harness();
    expect(command.getArgumentCompletions("")).toStrictEqual([
      { value: "on", label: "on" },
      { value: "off", label: "off" },
    ]);
    expect(command.getArgumentCompletions("of")).toStrictEqual([{ value: "off", label: "off" }]);
    expect(command.getArgumentCompletions("x")).toStrictEqual([]);
  });

  test("no argument toggles", async () => {
    const { run, applied, notices } = harness();
    await run("  ");
    await run("");
    expect(applied).toStrictEqual([false, true]);
    expect(notices).toStrictEqual([
      ["Demo is off for this session.", "info"],
      ["Demo is on for this session.", "info"],
    ]);
  });

  test("explicit on and off set the state without toggling", async () => {
    const { run, applied } = harness();
    await run("off");
    await run("off");
    await run(" on ");
    expect(applied).toStrictEqual([false, false, true]);
  });

  test("an invalid argument warns and changes nothing", async () => {
    const { run, applied, notices } = harness();
    await run("maybe");
    expect(applied).toStrictEqual([]);
    expect(notices).toStrictEqual([["Usage: /demo [on|off]", "warning"]]);
  });

  test("appends the note to the confirmation", async () => {
    const { run, notices } = harness((enabled) => ({
      note: ` Requested: ${String(enabled)}.`,
      level: "warning",
    }));
    await run("off");
    expect(notices).toStrictEqual([["Demo is off for this session. Requested: false.", "warning"]]);
  });
});
