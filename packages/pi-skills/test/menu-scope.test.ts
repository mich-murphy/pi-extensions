import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";
import { linkedWorktree, mainCheckout, workspace, writeFile, writeSkill } from "./support/files.ts";
import { fakeHosts } from "./support/host.ts";
import type { FakeHost } from "./support/host.ts";

const down = "\u001b[B";
const enter = "\r";
const escape = "\u001b";
const widths = [1, 8, 20, 40, 60, 120];
const projectKeys = [down, down, down, enter];
const emptyState = '{\n  "version": 7,\n  "files": {},\n  "repositories": {}\n}\n';

async function projectMenu(host: FakeHost) {
  const { menu, finished } = await host.command("", { columns: 120 });
  ok(menu, "expected /skills to open");
  menu.press(...projectKeys);
  return {
    menu,
    close: async (...keys: ReadonlyArray<string>) => {
      menu.press(...keys, escape, escape);
      await finished;
      expect(menu.closeCount).toBe(1);
    },
  };
}

describe("Context menu persistence", () => {
  test("uses physical storage scope for project rows even when search shows only one scope", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    mainCheckout(w.home);
    const common = mainCheckout(w.cwd);
    const notes = writeSkill(join(w.home, ".agents", "skills", "notes", "SKILL.md"));
    const agent = writeSkill(join(w.agentDir, "skills", "agent", "SKILL.md"));
    const design = writeSkill(join(w.cwd, ".claude", "skills", "design", "SKILL.md"));
    const path = join(w.agentDir, "pi-skills.json");
    const host = hosts.create(w.cwd);
    host.start();
    host.options.skills = [notes, agent];
    const perPath = await projectMenu(host);
    expect(
      perPath.menu
        .lines()
        .map((line) => line.trim())
        .filter((line) => line.startsWith("Project skills")),
    ).toStrictEqual(["Project skills · per path"]);
    expect(perPath.menu.lines()).toContainEqual(expect.stringMatching(/^\s+notes\s+Off\s+/u));
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expect(host.read(notes.filePath)).resolves.toMatchObject({ block: true });
    perPath.menu.press(enter, down, enter);
    expect(perPath.menu.lines()).toContainEqual(expect.stringMatching(/^→ notes\s+On\s+/u));
    expect(readFileSync(path, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {\n    "${notes.filePath}": "enabled",\n    "${agent.filePath}": "enabled"\n  },\n  "repositories": {}\n}\n`,
    );
    await perPath.close();
    host.options.skills = [design];
    const shared = await projectMenu(host);
    expect(
      shared.menu
        .lines()
        .map((line) => line.trim())
        .filter((line) => line.startsWith("Project skills")),
    ).toStrictEqual(["Project skills · all worktrees"]);
    expect(shared.menu.lines()).toContainEqual(expect.stringMatching(/^→ design\s+Off\s+/u));
    await shared.close();
    host.options.skills = [notes, design];
    const mixed = await projectMenu(host);
    expect(mixed.menu.lines().map((line) => line.trim())).toContain("Project skills · mixed scope");
    mixed.menu.press("d", "e", "s", "i", "g", "n");
    const filtered = mixed.menu.lines();
    expect(filtered.map((line) => line.trim())).toContain("Project skills · mixed scope");
    expect(filtered).not.toContainEqual(expect.stringMatching(/^\s+notes\s+/u));
    expect(filtered).toContainEqual(expect.stringMatching(/^→ design\s+Off\s+/u));
    expect(host.prompt().options.skills.map(({ name }) => name)).toStrictEqual(["notes"]);
    await expect(host.read(design.filePath)).resolves.toStrictEqual({
      block: true,
      reason:
        '/skills blocked access to skill "design". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
    });
    await expect(host.read(notes.filePath)).resolves.toBeUndefined();
    mixed.menu.press(enter);
    expect(mixed.menu.lines()).toContainEqual(expect.stringMatching(/^→ design\s+On\s+/u));
    expect(readFileSync(path, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {\n    "${notes.filePath}": "enabled",\n    "${agent.filePath}": "enabled"\n  },\n  "repositories": {\n    "${common}": {\n      ".claude/skills/design/SKILL.md": "enabled"\n    }\n  }\n}\n`,
    );
    expect(host.prompt().options.skills.map(({ name }) => name)).toStrictEqual(["notes", "design"]);
    await expect(host.read(design.filePath)).resolves.toBeUndefined();
    mixed.menu.press(escape, "n", "o", "t", "e", "s");
    expect(mixed.menu.lines().map((line) => line.trim())).toContain("Project skills · mixed scope");
    expect(mixed.menu.lines()).toContainEqual(expect.stringMatching(/^→ notes\s+On\s+/u));
    expect(mixed.menu.lines()).not.toContainEqual(expect.stringMatching(/^[ →] design\s+/u));
    await mixed.close(escape);
  });

  test("reopens with the new repository scope and does not inherit another checkout's choice", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const relative = ".claude/skills/design/SKILL.md";
    const local = writeSkill(join(w.cwd, relative));
    const other = join(w.root, "other");
    const otherCommon = mainCheckout(other);
    writeSkill(join(other, relative));
    const path = writeFile(
      join(w.agentDir, "pi-skills.json"),
      JSON.stringify({
        version: 7,
        files: { [local.filePath]: "enabled" },
        repositories: { [otherCommon]: { [relative]: "enabled" } },
      }),
    );
    const host = hosts.create(w.cwd);
    host.start();
    host.options.skills = [local];
    const before = await projectMenu(host);
    expect(before.menu.lines().map((line) => line.trim())).toContain("Project skills · per path");
    expect(before.menu.lines()).toContainEqual(expect.stringMatching(/^→ design\s+On\s+/u));
    before.menu.press(enter);
    expect(readFileSync(path, "utf8")).toBe(
      `{\n  "version": 7,\n  "files": {},\n  "repositories": {\n    "${otherCommon}": {\n      ".claude/skills/design/SKILL.md": "enabled"\n    }\n  }\n}\n`,
    );
    before.menu.press(enter);
    expect(before.menu.lines()).toContainEqual(expect.stringMatching(/^→ design\s+On\s+/u));
    await before.close();
    mainCheckout(w.cwd);
    const after = await projectMenu(host);
    expect(after.menu.lines().map((line) => line.trim())).toContain(
      "Project skills · all worktrees",
    );
    expect(after.menu.lines()).toContainEqual(expect.stringMatching(/^→ design\s+Off\s+/u));
    expect(host.prompt().options.skills).toStrictEqual([]);
    await expect(host.read(local.filePath)).resolves.toMatchObject({ block: true });
    await after.close();
  });

  test("alternates the shared deploy choice with Space and rewrites legacy worktree entries as v7", async () => {
    using w = workspace();
    using hosts = fakeHosts();
    const common = mainCheckout(w.cwd);
    const linked = join(w.root, "linked");
    linkedWorktree(linked, common);
    const relative = ".agents/skills/deploy/SKILL.md";
    const mainSkill = writeSkill(join(w.cwd, relative));
    const linkedSkill = writeSkill(join(linked, relative));
    const path = writeFile(
      join(w.agentDir, "pi-skills.json"),
      JSON.stringify({
        version: 6,
        overrides: { [mainSkill.filePath]: "enabled", [linkedSkill.filePath]: "enabled" },
      }),
    );
    const mainHost = hosts.create(w.cwd);
    const linkedHost = hosts.create(linked);
    mainHost.start();
    linkedHost.start();
    mainHost.options.skills = [mainSkill];
    linkedHost.options.skills = [linkedSkill];
    const { menu, close } = await projectMenu(linkedHost);
    expect(menu.lines()).toContainEqual(expect.stringMatching(/^→ deploy\s+On\s+/u));
    const enabled = `{\n  "version": 7,\n  "files": {},\n  "repositories": {\n    "${common}": {\n      ".agents/skills/deploy/SKILL.md": "enabled"\n    }\n  }\n}\n`;
    const refusal = {
      block: true,
      reason:
        '/skills blocked access to skill "deploy". Continue without it, do not retry it with any path or tool, and ask the user for access only if you need it.',
    };
    for (const [mark, bytes, names, blocked] of [
      ["Off", emptyState, [], refusal],
      ["On", enabled, ["deploy"], undefined],
      ["Off", emptyState, [], refusal],
      ["On", enabled, ["deploy"], undefined],
    ] as const) {
      menu.press(" ");
      const deployRows = menu.lines().filter((line) => line.startsWith("→ deploy"));
      expect(
        deployRows.map((line) =>
          line
            .replace(/\s+“.*$/u, "")
            .trim()
            .replaceAll(/ {2,}/gu, " "),
        ),
      ).toStrictEqual([`→ deploy ${mark}`]);
      expect(readFileSync(path, "utf8")).toBe(bytes);
      expect(mainHost.prompt().options.skills.map(({ name }) => name)).toStrictEqual(names);
      expect(linkedHost.prompt().options.skills.map(({ name }) => name)).toStrictEqual(names);
      await expect(mainHost.read(mainSkill.filePath)).resolves.toStrictEqual(blocked);
      await expect(linkedHost.read(linkedSkill.filePath)).resolves.toStrictEqual(blocked);
      for (const width of widths) {
        expect(
          menu
            .render(width)
            .map((line) => visibleWidth(line))
            .every((cells) => cells <= width),
        ).toBe(true);
      }
    }
    await close();
  });
});
