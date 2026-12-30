import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import type { SavedAgent } from "../contract.ts";
import type { Controls } from "../view.ts";
import { showSubagents } from "../view.ts";
import { choice } from "./fixtures/coordinator-host.ts";

const agent: SavedAgent = {
  name: "helper",
  conversation: "conversation",
  sessionFile: "/unused",
  model: choice,
  location: null,
  tools: null,
  archived: false,
  run: null,
  latestOutcome: null,
};

function menu(
  agents: ReadonlyArray<SavedAgent>,
  keys: ReadonlyArray<string>,
  bindings: ConstructorParameters<typeof KeybindingsManager>[1] = {},
) {
  const frames: Array<ReadonlyArray<string>> = [];
  const requestRender = vi.fn<() => void>();
  const ui = {
    custom: vi.fn<Parameters<typeof showSubagents>[0]["custom"]>(async (build) => {
      const result = Promise.withResolvers<SavedAgent | undefined>();
      const component = build(
        { requestRender },
        undefined,
        new KeybindingsManager(TUI_KEYBINDINGS, bindings),
        result.resolve,
      );
      component.invalidate();
      frames.push(component.render(80));
      for (const key of keys) {
        component.handleInput(key);
        frames.push(component.render(80));
      }
      return result.promise;
    }),
    select: vi.fn<Parameters<typeof showSubagents>[0]["select"]>(),
    input: vi.fn<Parameters<typeof showSubagents>[0]["input"]>(),
    notify: vi.fn<Parameters<typeof showSubagents>[0]["notify"]>(),
  };
  const controls = {
    list: () => agents,
    sendFromView: vi.fn<Controls["sendFromView"]>(),
    stopFromView: vi.fn<Controls["stopFromView"]>(async () => undefined),
    restoreFromView: vi.fn<Controls["restoreFromView"]>(),
  };
  return { frames, requestRender, ui, controls, show: async () => showSubagents(ui, controls) };
}

const up = "\u001b[A";
const down = "\u001b[B";
const enter = "\r";
const escape = "\u001b";

describe("subagents menu", () => {
  test("shows an empty notice without opening the picker", async () => {
    const m = menu([], []);
    await m.show();
    expect(m.ui.notify).toHaveBeenCalledExactlyOnceWith("No subagents in this session.", "info");
    expect(m.ui.custom).not.toHaveBeenCalled();
  });

  test("sorts by state, scrolls, clamps its cursor, and dispatches Restore", async () => {
    const archived = { ...agent, archived: true, name: "old", conversation: "old-id" };
    const failed = {
      ...agent,
      name: "failed",
      latestOutcome: { state: "failed", text: "x" },
    } as const;
    const inactive = Array.from({ length: 8 }, (_, i) => ({ ...agent, name: `idle-${i}` }));
    const m = menu(
      [archived, ...inactive, failed],
      [up, ...Array.from({ length: 11 }, () => down), enter],
    );
    m.ui.select.mockResolvedValue("Restore");
    await m.show();
    expect(m.frames[0]?.[1]).toBe("› Failed · failed · fixture/one");
    expect(m.frames[1]).toStrictEqual(m.frames[0]);
    expect(m.frames.at(-1)?.at(-2)).toBe("› Archived · old · fixture/one");
    expect(m.requestRender).toHaveBeenCalledTimes(13);
    expect(m.ui.select).toHaveBeenCalledExactlyOnceWith("old", ["Restore"]);
    expect(m.controls.restoreFromView).toHaveBeenCalledExactlyOnceWith("old-id");
  });

  test("follows the user’s own selection keys", async () => {
    const other = { ...agent, name: "other", conversation: "other-id" };
    const m = menu([agent, other], [down, "j", "l"], {
      "tui.select.down": "j",
      "tui.select.confirm": "l",
    });
    m.ui.select.mockResolvedValue("Stop");
    await m.show();
    expect(m.frames[1]).toStrictEqual(m.frames[0]);
    expect(m.frames[0]?.at(-1)).toContain("j down · l confirm");
    expect(m.controls.stopFromView).toHaveBeenCalledExactlyOnceWith("other-id", false);
  });

  test("Escape closes the picker without selecting an action", async () => {
    const m = menu([agent], [escape]);
    await m.show();
    expect(m.ui.select).not.toHaveBeenCalled();
  });

  test.each([
    ["Stop", false],
    ["Archive", true],
  ] as const)("dispatches %s", async (action, archive) => {
    const m = menu([agent], [enter]);
    m.ui.select.mockResolvedValue(action);
    await m.show();
    expect(m.ui.select).toHaveBeenCalledExactlyOnceWith("helper", ["Message", "Stop", "Archive"]);
    expect(m.controls.stopFromView).toHaveBeenCalledExactlyOnceWith("conversation", archive);
  });

  test("dispatches Message with the supplied text", async () => {
    const m = menu([agent], [enter]);
    m.ui.select.mockResolvedValue("Message");
    m.ui.input.mockResolvedValue("question");
    await m.show();
    expect(m.ui.input).toHaveBeenCalledExactlyOnceWith(
      "Message helper as main, which also gets the answer",
    );
    expect(m.controls.sendFromView).toHaveBeenCalledExactlyOnceWith("conversation", "question");
  });

  test.each([undefined, ""])("does not send cancelled or empty input (%j)", async (input) => {
    const m = menu([agent], [enter]);
    m.ui.select.mockResolvedValue("Message");
    m.ui.input.mockResolvedValue(input);
    await m.show();
    expect(m.controls.sendFromView).not.toHaveBeenCalled();
  });
});
