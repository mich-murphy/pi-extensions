import { ok } from "node:assert/strict";
import { join } from "node:path";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { KeybindingsManager } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { workspace } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import type { CommandRun } from "./support/host.ts";
import { skill } from "./support/inputs.ts";
import type { MenuView } from "./support/menu-driver.ts";
import { unavailableState } from "./support/state-errors.ts";
import { MemoryStore, overrides } from "./support/store.ts";

const up = "\u001b[A";
const down = "\u001b[B";
const enter = "\r";
const escape = "\u001b";
const pageDown = "\u001b[6~";
const pageUp = "\u001b[5~";
const widths = [1, 8, 20, 40, 60, 120];
const deniedSave =
  "Could not update pi-skills state at /state.json: permission denied. Check the file and folder permissions.\nThe toggle was not saved.";
const ioSave =
  "Could not update pi-skills state at /state.json: the file system reported EIO. Check the file, its folder permissions and free disk space.\nThe toggle was not saved.";

function opened(run: CommandRun): MenuView {
  ok(run.menu, "expected /skills to open");
  return run.menu;
}

function counts(menu: MenuView) {
  return menu
    .lines()
    .filter((line) => /^[ →] (?:Global|Project) (?:instructions|skills) {2,}/u.test(line))
    .map((line) => line.slice(2).replaceAll(/ {2,}/gu, " "));
}

function marks(menu: MenuView) {
  return menu.lines().flatMap((line) => {
    const match =
      /^(?<prefix>→ | {2})(?<label>\S+) {2,}(?<state>On|Off|Manual only|Always on)(?: {2,}|$)/u.exec(
        line,
      );
    return match?.groups === undefined
      ? []
      : [`${match.groups.prefix === "→ " ? "→ " : ""}${match.groups.label} ${match.groups.state}`];
  });
}

describe("The /skills command", () => {
  test("registers only /skills and explains why a command could not open a menu", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const legacy = join(w.agentDir, "skills", "research", "SKILL.md");
    const initial = overrides([[legacy, "disabled"]]);
    const store = new MemoryStore(initial);
    const host = hosts.create(w.cwd, { store });
    host.start();
    expect([...host.commands.keys()]).toStrictEqual(["skills"]);
    expect(host.commands.get("skills")?.description).toMatch(
      /enable.*disable.*instructions.*skills/iu,
    );
    for (const run of [
      await host.command("unexpected"),
      await host.command("  ", { mode: "rpc" }),
      await host.command(),
    ]) {
      expect(run.menu).toBeUndefined();
      await run.finished;
    }
    expect(host.notices).toStrictEqual([
      ["Usage: /skills", "error"],
      ["`/skills` works only in the interactive TUI.", "error"],
      ["No instructions or skills that can be toggled are loaded.", "info"],
    ]);
    expect(store.reads).toBe(0);
    host.options.skills = [skill(legacy, { sourceInfo: { scope: "user" } })];
    store.loadError = unavailableState("load", "/state.json", "EACCES", undefined);
    const denied = await host.command();
    expect(denied.menu).toBeUndefined();
    await denied.finished;
    expect(host.notices.slice(3)).toStrictEqual([
      [
        "Could not load pi-skills state at /state.json: permission denied. Check the file and folder permissions.\nManaged resources are omitted from the prompt, and reads may be blocked until the file is fixed.",
        "error",
      ],
    ]);
    expect(store.writes).toStrictEqual([]);
    expect(store.state.files).toStrictEqual(new Map([[legacy, "disabled"]]));
    store.loadError = undefined;
    const healthy = await host.command("  ");
    const menu = opened(healthy);
    expect(menu.lines().map((line) => line.trim())).toContain("Context");
    expect(counts(menu)).toStrictEqual([
      "Global instructions Not loaded",
      "Global skills 0 on",
      "Project instructions 0 on",
      "Project skills 0 on",
    ]);
    menu.press(escape);
    await healthy.finished;
    expect(host.notices).toHaveLength(4);
    expect(store.writes).toStrictEqual([]);
  });

  test.each([
    {
      title: "project skills",
      keys: [down, down, down, enter],
      toResearch: [up, up, enter],
      value: "enabled",
      before: "→ deploy Off",
      after: "→ deploy On",
    },
    {
      title: "project instructions",
      keys: [down, down, enter],
      toResearch: [up, enter],
      value: "disabled",
      before: "→ AGENTS.md On",
      after: "→ AGENTS.md Off",
    },
  ] as const)(
    "refreshes all four counts from the state returned after saving $title",
    async ({ title, keys, toResearch, value, before, after }) => {
      using w = workspace();
      using hosts = fakeHosts();
      const global = join(w.agentDir, "AGENTS.md");
      const project = join(w.cwd, "AGENTS.md");
      const research = join(w.agentDir, "skills", "research", "SKILL.md");
      const deploy = join(w.cwd, "deploy", "SKILL.md");
      const selected = { "project skills": deploy, "project instructions": project }[title];
      const updated = overrides([
        [global, "enabled"],
        [research, "disabled"],
        [project, "disabled"],
        [deploy, "enabled"],
      ]);
      const store = new MemoryStore(overrides([[global, "disabled"]]));
      const host = hosts.create(w.cwd, { store });
      host.start();
      host.options.contextFiles = [
        { path: global, content: "# Global" },
        { path: project, content: "# Project" },
      ];
      host.options.skills = [skill(research, { sourceInfo: { scope: "user" } }), skill(deploy)];
      const run = await host.command();
      const menu = opened(run);
      const original = [
        "Global instructions 1 off",
        "Global skills 1 on",
        "Project instructions 1 on",
        "Project skills 0 on",
      ];
      const refreshed = [
        "Global instructions Always on",
        "Global skills 0 on",
        "Project instructions 0 on",
        "Project skills 1 on",
      ];
      expect(counts(menu)).toStrictEqual(original);
      menu.press(...keys);
      expect(marks(menu)).toStrictEqual([before]);
      store.updateError = unavailableState("update", "/state.json", "EACCES", undefined);
      menu.press(enter);
      expect(marks(menu)).toStrictEqual([before]);
      expect(store.state.files).toStrictEqual(new Map([[global, "disabled"]]));
      menu.press(escape);
      expect(counts(menu)).toStrictEqual(original);
      expect(store.writes).toStrictEqual([[selected, value]]);
      store.updateError = undefined;
      store.onWrite = () => Result.succeed(updated);
      menu.press(enter, enter);
      expect(marks(menu)).toStrictEqual([after]);
      expect(store.state.files).toStrictEqual(
        new Map([
          [global, "enabled"],
          [research, "disabled"],
          [project, "disabled"],
          [deploy, "enabled"],
        ]),
      );
      menu.press(escape);
      expect(counts(menu)).toStrictEqual(refreshed);
      menu.press(...toResearch);
      expect(marks(menu)).toStrictEqual(["→ research Off"]);
      store.updateError = unavailableState("update", "/state.json", "EACCES", undefined);
      menu.press(enter, enter);
      expect(marks(menu)).toStrictEqual(["→ research Off"]);
      menu.press(escape);
      expect(counts(menu)).toStrictEqual(refreshed);
      expect(host.notices).toStrictEqual([
        [deniedSave, "error"],
        [deniedSave, "error"],
      ]);
      expect(store.writes).toStrictEqual([
        [selected, value],
        [selected, value],
        [research, "default"],
        [research, "default"],
      ]);
      expect(store.reads).toBe(1);
      menu.press(escape);
      await run.finished;
    },
  );

  test("confirms an unpainted page jump and retains the filtered selection through resize and save failure", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const global = join(w.agentDir, "AGENTS.md");
    const p01 = join(w.cwd, "pick-01", "SKILL.md");
    const p03 = join(w.cwd, "pick-03", "SKILL.md");
    const initial = overrides([[global, "disabled"]]);
    const p03On = overrides([
      [global, "disabled"],
      [p03, "enabled"],
    ]);
    const p01On = overrides([
      [global, "disabled"],
      [p01, "enabled"],
      [p03, "enabled"],
    ]);
    const store = new MemoryStore(initial);
    const failure = Result.fail(unavailableState("update", "/state.json", "EIO", undefined));
    const outcomes = [
      failure,
      Result.succeed(p03On),
      failure,
      Result.succeed(p01On),
      failure,
      Result.succeed(p03On),
      failure,
      Result.succeed(overrides([[p03, "enabled"]])),
    ].values();
    store.onWrite = () => {
      const next = outcomes.next();
      ok(next.done !== true, "unexpected extra save");
      return next.value;
    };
    const host = hosts.create(w.cwd, { store });
    host.start();
    host.options.contextFiles = [{ path: global, content: "# Global" }];
    host.options.skills = [
      "pick-00",
      "pick-01",
      "pick-02",
      "pick-03",
      "pick-04",
      "pick-05",
      "pick-06",
      "pick-07",
      "other-08",
      "other-09",
    ].map((name) =>
      skill(join(w.cwd, name, "SKILL.md"), {
        description: "",
        disableModelInvocation: name === "pick-07",
      }),
    );
    const run = await host.command("", { rows: 17, columns: 70 });
    const menu = opened(run);
    menu.press(down, down, down, enter);
    expect(marks(menu)).toStrictEqual([
      "→ other-08 Off",
      "other-09 Off",
      "pick-00 Off",
      "pick-01 Off",
      "pick-02 Off",
    ]);
    menu.press(up);
    expect(marks(menu)).toStrictEqual([
      "pick-03 Off",
      "pick-04 Off",
      "pick-05 Off",
      "pick-06 Off",
      "→ pick-07 Manual only",
    ]);
    menu.press(enter, " ", down);
    expect(marks(menu)[0]).toBe("→ other-08 Off");
    expect(store.writes).toStrictEqual([]);
    menu.press(pageDown, enter);
    expect(store.writes).toStrictEqual([[p03, "enabled"]]);
    expect(store.state.files).toStrictEqual(new Map([[global, "disabled"]]));
    expect(marks(menu)).toStrictEqual([
      "pick-01 Off",
      "pick-02 Off",
      "→ pick-03 Off",
      "pick-04 Off",
      "pick-05 Off",
    ]);
    expect(host.notices).toStrictEqual([[ioSave, "error"]]);
    menu.press(enter);
    expect(marks(menu)).toStrictEqual([
      "pick-01 Off",
      "pick-02 Off",
      "→ pick-03 On",
      "pick-04 Off",
      "pick-05 Off",
    ]);
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p03, "enabled"],
      ]),
    );
    menu.resize({ rows: 18 });
    menu.press(pageDown);
    expect(marks(menu)).toStrictEqual([
      "pick-02 Off",
      "pick-03 On",
      "pick-04 Off",
      "pick-05 Off",
      "pick-06 Off",
      "→ pick-07 Manual only",
    ]);
    menu.press(pageUp);
    expect(marks(menu)).toStrictEqual([
      "other-08 Off",
      "other-09 Off",
      "pick-00 Off",
      "→ pick-01 Off",
      "pick-02 Off",
      "pick-03 On",
    ]);
    menu.press(pageUp);
    expect(marks(menu)[0]).toBe("→ other-08 Off");
    menu.press("p", "i", "c", "k", " ");
    expect(menu.render().join("\n")).toContain(`pick ${CURSOR_MARKER}`);
    expect(marks(menu)).toStrictEqual([
      "→ pick-00 Off",
      "pick-01 Off",
      "pick-02 Off",
      "pick-03 On",
      "pick-04 Off",
      "pick-05 Off",
    ]);
    expect(store.writes).toStrictEqual([
      [p03, "enabled"],
      [p03, "enabled"],
    ]);
    menu.press(down);
    menu.resize({ columns: 55 });
    expect(marks(menu)[1]).toBe("→ pick-01 Off");
    menu.press(enter);
    expect(marks(menu)).toStrictEqual([
      "pick-00 Off",
      "→ pick-01 Off",
      "pick-02 Off",
      "pick-03 On",
      "pick-04 Off",
      "pick-05 Off",
    ]);
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p03, "enabled"],
      ]),
    );
    menu.press(enter);
    expect(marks(menu)[1]).toBe("→ pick-01 On");
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p01, "enabled"],
        [p03, "enabled"],
      ]),
    );
    menu.press("z", "z", "z", enter, " ");
    expect(menu.lines()).toContain("  No matches");
    expect(marks(menu)).toStrictEqual([]);
    expect(menu.lines().filter((line) => line.startsWith("→ "))).toStrictEqual([]);
    expect(store.writes).toHaveLength(4);
    menu.press(escape);
    expect(marks(menu)[0]).toBe("→ other-08 Off");
    menu.press(down, down, down, " ");
    expect(marks(menu)[3]).toBe("→ pick-01 On");
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p01, "enabled"],
        [p03, "enabled"],
      ]),
    );
    menu.press(" ");
    expect(marks(menu)[3]).toBe("→ pick-01 Off");
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p03, "enabled"],
      ]),
    );
    menu.press(escape, down, enter, enter);
    expect(marks(menu)).toStrictEqual(["→ AGENTS.md Off"]);
    expect(store.state.files).toStrictEqual(
      new Map([
        [global, "disabled"],
        [p03, "enabled"],
      ]),
    );
    menu.press(enter, enter, " ");
    expect(marks(menu)).toStrictEqual(["→ AGENTS.md Always on"]);
    expect(host.notices).toStrictEqual(Array.from({ length: 4 }, () => [ioSave, "error"]));
    expect(store.writes).toStrictEqual([
      [p03, "enabled"],
      [p03, "enabled"],
      [p01, "enabled"],
      [p01, "enabled"],
      [p01, "default"],
      [p01, "default"],
      [global, "default"],
      [global, "default"],
    ]);
    expect(store.state.files).toStrictEqual(new Map([[p03, "enabled"]]));
    menu.press(escape, escape, escape);
    await run.finished;
    expect(menu.closeCount).toBe(1);
    const reopened = await host.command("", { rows: 22, columns: 95 });
    const reopenedMenu = opened(reopened);
    expect(counts(reopenedMenu)).toStrictEqual([
      "Global instructions Always on",
      "Global skills 0 on",
      "Project instructions 0 on",
      "Project skills 1 on",
    ]);
    reopenedMenu.press(down, down, down, enter);
    expect(marks(reopenedMenu)).toStrictEqual([
      "→ other-08 Off",
      "other-09 Off",
      "pick-00 Off",
      "pick-01 Off",
      "pick-02 Off",
      "pick-03 On",
      "pick-04 Off",
      "pick-05 Off",
      "pick-06 Off",
      "pick-07 Manual only",
    ]);
    reopenedMenu.press(escape, escape);
    await reopened.finished;
    expect(store.writes).toHaveLength(8);
  });

  test("saves once per configured confirm or unfiltered Space and does not toggle on Enter", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    const deploy = join(w.cwd, "deploy", "SKILL.md");
    const confirm = "\u0019";
    host.start();
    host.options.skills = [skill(deploy)];
    const run = await host.command("", {
      keybindings: new KeybindingsManager({ "tui.select.confirm": "ctrl+y" }),
    });
    const menu = opened(run);
    menu.press(down, down, down, confirm);
    expect(menu.lines()).toContain("  Type to search · ctrl+y toggle · Esc back");
    expect(marks(menu)).toStrictEqual(["→ deploy Off"]);
    expect(store.writes).toStrictEqual([]);
    const writes = [
      [deploy, "enabled"],
      [deploy, "default"],
      [deploy, "enabled"],
      [deploy, "default"],
    ];
    for (const [key, mark, count, choices] of [
      [enter, "Off", 0, []],
      [confirm, "On", 1, [[deploy, "enabled"]]],
      [confirm, "Off", 2, []],
      [" ", "On", 3, [[deploy, "enabled"]]],
      ["d", "On", 3, [[deploy, "enabled"]]],
      [" ", "On", 3, [[deploy, "enabled"]]],
      [enter, "On", 3, [[deploy, "enabled"]]],
      [confirm, "Off", 4, []],
    ] as const) {
      menu.press(key);
      expect(marks(menu)).toStrictEqual([`→ deploy ${mark}`]);
      expect(store.writes).toStrictEqual(writes.slice(0, count));
      expect(store.state.files).toStrictEqual(new Map(choices));
    }
    expect(menu.render().join("\n")).toContain(`d ${CURSOR_MARKER}`);
    menu.press(escape, escape, escape);
    await run.finished;
  });

  test("pages harmlessly through no matches and can toggle again after clearing search", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const store = new MemoryStore();
    const host = hosts.create(w.cwd, { store });
    const deploy = skill(join(w.cwd, "deploy", "SKILL.md"));
    const review = skill(join(w.cwd, "review", "SKILL.md"));
    host.options.skills = [deploy, review];
    const run = await host.command();
    const menu = opened(run);
    menu.press(down, down, down, enter, "z");
    const empty = menu.lines();
    expect(empty).toContain("  No matches");
    for (const page of [pageUp, pageDown]) {
      menu.press(page);
      expect(menu.lines()).toStrictEqual(empty);
    }
    expect(store.writes).toStrictEqual([]);

    menu.press(escape, enter);
    expect(marks(menu)).toStrictEqual(["→ deploy On", "review Off"]);
    expect(store.writes).toStrictEqual([[deploy.filePath, "enabled"]]);
    menu.press(escape, escape);
    await run.finished;
  });

  test("shows one accurate Escape hint and clears search before backing out or closing", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const host = hosts.create(w.cwd, { store: new MemoryStore() });
    host.start();
    host.options.skills = [
      ...Array.from({ length: 25 }, (_, n) =>
        skill(join(w.agentDir, "skills", `hint-${n}`, "SKILL.md"), {
          sourceInfo: { scope: "user" },
        }),
      ),
      skill(join(w.cwd, "deploy", "SKILL.md")),
    ];
    const run = await host.command("", { columns: 120 });
    const menu = opened(run);
    menu.press(down, enter);
    for (const [keys, hint, indicator] of [
      [[], "  Type to search · Enter toggle · Esc back", ["  (1/25)"]],
      [["h"], "  Enter toggle · Esc clear", ["  (1/25)"]],
      [[escape], "  Type to search · Enter toggle · Esc back", ["  (1/25)"]],
      [["z", "z", "z"], "  Enter toggle · Esc clear", ["  No matches"]],
      [[escape], "  Type to search · Enter toggle · Esc back", ["  (1/25)"]],
    ] as const) {
      menu.press(...keys);
      const lines = menu.lines(120);
      expect(lines.filter((line) => line.includes("Esc"))).toStrictEqual([hint]);
      expect(lines.filter((line) => /^ {2}(?:No matches|\(1\/25\))$/u.test(line))).toStrictEqual(
        indicator,
      );
      expect(lines.join("\n")).not.toContain("Enter/Space to change");
      for (const width of widths) {
        expect(
          menu
            .render(width)
            .map((line) => visibleWidth(line))
            .every((cells) => cells <= width),
        ).toBe(true);
      }
    }
    menu.press(escape, down, down, enter, "d");
    expect(menu.lines()).toContain("  Enter toggle · Esc clear");
    menu.press(escape);
    expect(marks(menu)).toStrictEqual(["→ deploy Off"]);
    expect(menu.lines()).toContain("  Type to search · Enter toggle · Esc back");
    expect(menu.closeCount).toBe(0);
    menu.press(escape);
    expect(menu.lines().map((line) => line.trim())).toContain("Context");
    expect(menu.closeCount).toBe(0);
    menu.press(escape);
    await run.finished;
    expect(menu.closeCount).toBe(1);
  });
});
