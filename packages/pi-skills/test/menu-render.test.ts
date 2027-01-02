import { join } from "node:path";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { KeybindingsManager } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { createContextMenu } from "../menu.ts";
import { resourcePathId } from "../resource-path.ts";
import { ResourcePolicy } from "../resources.ts";
import type { ToggleResource, ToggleValue } from "../resources.ts";
import { workspace } from "./support/files.ts";
import { driveMenu } from "./support/menu-driver.ts";
import type { MenuConfig, MenuView } from "./support/menu-driver.ts";
import { overrides } from "./support/store.ts";

const enter = "\r";
const escape = "\u001b";
const down = "\u001b[B";
const widths = [1, 8, 20, 40, 60, 120];
const autosave = "Auto-save: each change is saved immediately.";

function resource(
  dir: string,
  label: string,
  fields: Partial<ToggleResource> = {},
): ToggleResource {
  return {
    id: resourcePathId(join(dir, label), dir),
    label,
    description: "",
    origin: "global",
    kind: "skill",
    editability: "editable",
    ...fields,
  };
}

async function mount(
  resources: ReadonlyArray<ToggleResource>,
  config?: MenuConfig,
  policy = () => new ResourcePolicy(overrides()),
  save: (item: ToggleResource, value: ToggleValue) => void = () => undefined,
) {
  return driveMenu(
    (tui, theme, keybindings, done) =>
      createContextMenu({
        resources,
        policy,
        save,
        tui,
        theme,
        keybindings,
        done,
      }),
    config,
  );
}

function text(menu: MenuView) {
  return menu.lines().map((line) => line.trim().replace(/^→\s+/u, "").replaceAll(/ {2,}/gu, " "));
}

describe("Context menu rendering", () => {
  test("shows ordered context counts and keeps auto-save guidance on the root", async () => {
    using w = workspace();
    const menu = await mount([
      resource(w.cwd, "deploy", { origin: "project" }),
      resource(w.agentDir, "research"),
      resource(w.cwd, "AGENTS.md", {
        kind: "instruction",
        origin: "project",
        description: "Working Agreement",
      }),
      resource(w.agentDir, "AGENTS.md", { kind: "instruction" }),
    ]);
    expect(text(menu).slice(1, 9)).toStrictEqual([
      "Context",
      autosave,
      "",
      "Global instructions Always on",
      "Global skills 1 on",
      "Project instructions 1 on",
      "Project skills 0 on",
      "",
    ]);
    menu.press(down, down, enter);
    expect(text(menu)).toContain("Project instructions · per path");
    expect(text(menu).filter((line) => line.startsWith("AGENTS.md"))).toStrictEqual([
      "AGENTS.md On “Working Agreement”",
    ]);
    expect(text(menu)).not.toContain(autosave);
    menu.press(escape);
    expect(text(menu)).toContain("Context");
    expect(menu.closeCount).toBe(0);
    menu.press(escape, escape);
    expect(menu.closeCount).toBe(1);
  });

  test("does not show a cursor in a submenu opened before Pi gives the menu focus", async () => {
    using w = workspace();
    const menu = await mount([resource(w.agentDir, "searchable")], { initiallyFocused: false });
    menu.press(down, enter, "search");
    expect(menu.render().join("\n")).not.toContain(CURSOR_MARKER);
    menu.focus(true);
    expect(menu.render().join("\n")).toContain(CURSOR_MARKER);
  });

  test("labels unloaded categories and does not open an empty category", async () => {
    const menu = await mount([]);
    const expected = [
      "Global instructions Not loaded",
      "Global skills 0 on",
      "Project instructions 0 on",
      "Project skills 0 on",
    ];
    expect(text(menu).slice(4, 8)).toStrictEqual(expected);
    for (const keys of [[enter], [down, enter], [down, enter], [down, enter]]) {
      menu.press(...keys);
      expect(text(menu)).toContain("Context");
      expect(text(menu).slice(4, 8)).toStrictEqual(expected);
    }
    menu.press(escape);
    expect(menu.closeCount).toBe(1);
  });

  test("leaves legacy global instructions off until explicitly enabled and then locks them on", async () => {
    using w = workspace();
    const first = resource(w.agentDir, "AGENTS.md", { kind: "instruction" });
    const second = resource(w.agentDir, "CLAUDE.md", { kind: "instruction" });
    const fixed = resource(w.agentDir, "AGENTS.override.md", { kind: "instruction" });
    const choices = new Map([
      [first.id, "disabled"],
      [second.id, "disabled"],
    ] as const);
    const save = vi.fn<(item: ToggleResource, value: ToggleValue) => void>((item) => {
      choices.delete(item.id);
    });
    const menu = await mount(
      [first, second, fixed],
      {},
      () => new ResourcePolicy(overrides([...choices])),
      save,
    );
    expect(text(menu)).toContain("Global instructions 2 off");
    menu.press(enter);
    expect(text(menu)).toContain("Global instructions");
    expect(text(menu).filter((line) => /(?:Off|Always on)$/u.test(line))).toStrictEqual([
      "AGENTS.md Off",
      "CLAUDE.md Off",
      "AGENTS.override.md Always on",
    ]);
    menu.press("\u001b[A", enter, " ");
    expect(save.mock.calls).toStrictEqual([]);
    menu.press(down, enter, enter, " ");
    expect(text(menu)).toContain("AGENTS.md Always on");
    expect(text(menu)).toContain("CLAUDE.md Off");
    expect(save.mock.calls).toStrictEqual([[first, "enabled"]]);
    menu.press(escape);
    expect(text(menu)).toContain("Global instructions 1 off");
    menu.press(enter, down, enter, escape);
    expect(text(menu)).toContain("Global instructions Always on");
    expect(save.mock.calls).toStrictEqual([
      [first, "enabled"],
      [second, "enabled"],
    ]);
    menu.press(escape);
  });

  test.each([
    [14, 100, 3, Infinity],
    [15, 100, 3, 0],
    [20, 100, 8, 0],
    [24, 80, 12, 0],
    [24, 100, 12, 0],
    [26, 100, 14, 0],
    [27, 100, 15, 0],
    [28, 100, 16, 0],
    [40, 100, 16, 0],
  ])(
    "shows the right number of skills at %i rows and %i columns",
    async (rows, columns, count, ignoredOverflow) => {
      using w = workspace();
      const items = Array.from({ length: 30 }, (_, n) =>
        resource(w.agentDir, `skill-${String(n).padStart(2, "0")}`),
      );
      const menu = await mount(items, { rows, columns });
      menu.press(down, enter);
      const lines = menu.lines();
      expect(lines.filter((line) => /^[ →] skill-\d\d\s+On\s*$/u.test(line))).toHaveLength(count);
      expect(lines.at(-2)).toBe("  Type to search · Enter toggle · Esc back");
      expect(lines.at(-1)).toBe("─".repeat(columns));
      expect(lines.length + 3).toBeLessThanOrEqual(rows + ignoredOverflow);
      menu.press(escape, escape);
    },
  );

  test("fits wide glyphs and shows a cleaned, tightly quoted source excerpt", async () => {
    using w = workspace();
    const label = "界".repeat(10);
    const menu = await mount([
      resource(w.agentDir, label, {
        description:
          "\u001b[31mExact  source wording across a long description with 界 and accents é.\u001b[0m",
      }),
      resource(w.agentDir, "blank", { description: "\u001b[31m  \t\u001b[0m" }),
    ]);
    menu.press(down, enter);
    expect(menu.lines(60).find((line) => line.includes(label))).toMatch(
      /^→ 界{10}\s+On\s+“Exact source.*\S…”$/u,
    );
    expect(menu.lines(120).find((line) => line.includes(label))).toMatch(
      /^→ 界{10}\s+On\s+“Exact source wording across a long description with 界 and accents é\.”$/u,
    );
    expect(menu.render(120).join("\n")).not.toContain("\u001b[31mExact");
    expect(
      menu
        .lines(120)
        .find((line) => line.includes("blank"))
        ?.trim(),
    ).toMatch(/^blank\s+On$/u);
    for (const width of widths) {
      expect(
        menu
          .render(width)
          .map((line) => visibleWidth(line))
          .every((cells) => cells <= width),
        `${width} cells`,
      ).toBe(true);
    }
    expect(menu.lines(20).join("\n")).not.toContain("“");
    menu.press(escape, escape);
  });

  test("aligns state and excerpt columns across names of different widths", async () => {
    using w = workspace();
    const menu = await mount([
      resource(w.agentDir, "short", { description: "Short source" }),
      resource(w.agentDir, "longer-name", { description: "Longer source" }),
    ]);
    menu.press(down, enter);
    const lines = menu.lines(90);
    const first = lines.findIndex((line) => line.includes("Short source"));
    const last = lines.findIndex((line) => line.includes("Longer source"));
    expect(first).toBeGreaterThan(0);
    expect(last).toBe(first + 1);
    expect(lines[first - 1]).toBe("");
    expect(lines[last + 1]).toBe("");
    expect(lines[first]?.indexOf("On")).toBe(lines[last]?.indexOf("On"));
    expect(lines[first]?.indexOf("“")).toBe(lines[last]?.indexOf("“"));
    expect(menu.lines(13).join("\n")).toContain("…");
  });

  test("requests a redraw after opening a submenu through the keyboard", async () => {
    using w = workspace();
    const request = vi.fn<() => void>();
    const menu = await driveMenu((tui, theme, keybindings, done) => {
      tui.requestRender = request;
      return createContextMenu({
        resources: [resource(w.agentDir, "readable")],
        policy: () => new ResourcePolicy(overrides()),
        save: () => undefined,
        tui,
        theme,
        keybindings,
        done,
      });
    });
    expect(request).not.toHaveBeenCalled();
    menu.press(down, enter);
    expect(request).toHaveBeenCalledTimes(2);
    expect(text(menu)).toContain("readable On");
  });

  test("shows the skill name and mark without an excerpt at 41 columns", async () => {
    using w = workspace();
    const label = "界".repeat(14);
    const menu = await mount([resource(w.agentDir, label, { description: "Source" })]);
    menu.press(down, enter);
    expect(
      menu
        .lines(41)
        .filter((line) => line.startsWith("→ "))
        .map((line) => line.trimEnd().replaceAll(/ {2,}/gu, " ")),
    ).toStrictEqual([`→ ${label} On`]);
    menu.press(escape, escape);
  });

  test("uses configured keys and passes focus to search without closing the menu", async () => {
    using w = workspace();
    const keybindings = new KeybindingsManager({
      "tui.select.confirm": ["ctrl+y", "enter"],
      "tui.select.cancel": ["ctrl+x", "escape"],
    });
    const menu = await mount([resource(w.agentDir, "research")], { keybindings });
    expect(text(menu)).toContain("ctrl+y open · ctrl+x close");
    menu.press(down, "\u0019");
    expect(text(menu)).toContain("Global skills");
    expect(text(menu)).toContain("Type to search · ctrl+y toggle · ctrl+x back");
    expect(menu.render().join("\n")).toContain(CURSOR_MARKER);
    menu.focus(false);
    expect(menu.render().join("\n")).not.toContain(CURSOR_MARKER);
    expect(text(menu)).toContain("research On");
    expect(menu.closeCount).toBe(0);
    menu.focus(true);
    menu.press("r");
    expect(text(menu)).toContain("ctrl+y toggle · ctrl+x clear");
    menu.press("\u0018");
    expect(text(menu)).toContain("Type to search · ctrl+y toggle · ctrl+x back");
    menu.press("\u0018");
    expect(text(menu)).toContain("Context");
    menu.press("\u0018");
    expect(menu.closeCount).toBe(1);
  });

  test("labels a missing confirm binding as unbound", async () => {
    using w = workspace();
    const keybindings = new KeybindingsManager({ "tui.select.confirm": [] });
    const menu = await mount([resource(w.agentDir, "research")], { keybindings });
    expect(text(menu)).toContain("Unbound open · Esc close");
    menu.press(down, enter);
    expect(text(menu)).toContain("Context");
    menu.press(escape);
  });
});
