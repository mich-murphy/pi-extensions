import assert from "node:assert/strict";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import type { Hit } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { testKeybindings, testTheme, testTui } from "../../../test-support/pi-tui";
import { registerPiSkills } from "../index";
import type { ToggleRegistration } from "../index";
import { resourcePathId } from "../resource-path";
import { ToggleStateUnavailable } from "../state";
import type { ToggleStateStore } from "../state";

const UP = "\u001b[A";
const DOWN = "\u001b[B";
const PAGE_UP = "\u001b[5~";
const PAGE_DOWN = "\u001b[6~";
const ENTER = "\r";
const ESC = "\u001b";
const cwd = "/pi-menu-property";
const labels = [
  "filtered-enter",
  "space-in-query",
  "paged-confirm-no-render",
  "resize-confirm",
  "read-only-no-write",
  "save-fail-then-success",
  "return-default",
  "reopened",
] as const;
type Witness = Hit<(typeof labels)[number]>;
type Write = Parameters<ToggleStateStore["set"]>;
type Choice = "enabled" | "disabled";
type Row = { name: string; id: Write[0]; manual: boolean };

function makeFixture(count: number, manual: number) {
  const rows: Array<Row> = Array.from({ length: count }, (_, index) => {
    const name = `${index < count - 2 ? "pick" : "other"}-${String(index).padStart(2, "0")}`;
    return { name, id: resourcePathId(join(cwd, name, "SKILL.md"), cwd), manual: index === manual };
  }).toSorted((a, b) => a.name.localeCompare(b.name));
  const skills: Array<Skill> = rows.map(({ id, name, manual: only }) => ({
    name,
    filePath: id,
    description: "",
    baseDir: cwd,
    disableModelInvocation: only,
    sourceInfo: { path: id, source: "local", scope: "project", origin: "top-level" },
  }));
  const global = resourcePathId(join(getAgentDir(), "AGENTS.md"), cwd);
  const choices = new Map<Write[0], Choice>([[global, "disabled"]]);
  const writes: Array<Write> = [];
  const load = () => Result.succeed({ files: new Map(choices), repositories: new Map() });
  const store: ToggleStateStore = {
    load,
    set: (...args) => {
      writes.push(args);
      if (writes.length % 2 === 1) {
        return Result.fail(
          new ToggleStateUnavailable(
            "update",
            "/fixture.json",
            "EIO",
            new Error("fixture failure"),
          ),
        );
      }
      const [id, value] = args;
      if (value === "default") {
        choices.delete(id);
      } else {
        choices.set(id, value);
      }
      return load();
    },
  };
  return { rows, skills, global, choices, writes, store };
}

type Fixture = ReturnType<typeof makeFixture>;
type Command = Parameters<ToggleRegistration["registerCommand"]>[1];

function skillsCommand(store: ToggleStateStore): Command {
  let registered: Command | undefined;
  registerPiSkills(
    {
      on: () => undefined,
      registerCommand: (_name, command) => {
        registered = command;
      },
      getCommands: () => [],
      exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false, truncated: false }),
    },
    store,
    () => undefined,
  );
  assert.ok(registered);
  return registered;
}

function checkRows(component: Component, model: MenuModel) {
  const lines = component.render(model.width).map((line) => stripVTControlCharacters(line).trim());
  const visible = model.visible();
  const selected = model.row();
  const highlights: Array<string | undefined> = [];
  const shown = new Set<string>();
  for (const line of lines) {
    const match = /^(?<cursor>→ )?(?<label>\S+)\s{2,}(?<state>On|Off|Manual only)$/u.exec(
      line,
    )?.groups;
    if (match !== undefined) {
      const row = visible.find(({ name }) => name === match.label);
      assert.ok(row, line);
      assert.equal(match.state, model.state(row), line);
      shown.add(row.name);
      if (match.cursor !== undefined) {
        highlights.push(row.name);
      }
    }
  }
  assert.deepEqual(highlights, selected === undefined ? [] : [selected.name], lines.join("\n"));
  assert.equal(shown.size, Math.min(visible.length, model.height - 12));
}

class MenuModel {
  index = 0;
  query = "";
  height = 17;
  width = 70;
  attempts = 0;
  readonly choices: Map<Write[0], Choice>;

  constructor(readonly fixture: Fixture) {
    this.choices = new Map(fixture.choices);
  }

  visible() {
    return this.fixture.rows.filter(({ name }) =>
      this.query.split(/ +/u).every((token) => name.startsWith(token)),
    );
  }

  row() {
    return this.visible()[this.index];
  }

  state(row: Row | undefined) {
    if (row?.manual === true) {
      return "Manual only";
    }
    return row !== undefined && this.choices.get(row.id) === "enabled" ? "On" : "Off";
  }

  search(query: string) {
    this.query = query;
    this.index = 0;
  }

  move(delta: number, page: boolean) {
    const last = this.visible().length - 1;
    const next = this.index + delta * (page ? this.height - 12 : 1);
    const size = last + 1;
    this.index = page ? Math.max(0, Math.min(next, last)) : (next + size) % Math.max(1, size);
  }

  write(component: Component, input: string, expected?: Write) {
    const before = this.fixture.writes.length;
    component.handleInput?.(input);
    assert.deepEqual(
      this.fixture.writes.slice(before),
      expected === undefined ? [] : [expected],
      "save for the intended row only",
    );
    if (expected !== undefined) {
      this.attempts += 1;
      if (this.attempts % 2 === 0) {
        const [id, value] = expected;
        if (value === "default") {
          this.choices.delete(id);
        } else {
          this.choices.set(id, value);
        }
      }
    }
    assert.deepEqual(this.fixture.choices, this.choices);
  }

  toggle(component: Component, input: string) {
    const row = this.row();
    const expected: Write | undefined =
      row === undefined || row.manual
        ? undefined
        : [row.id, this.choices.has(row.id) ? "default" : "enabled", "project"];
    this.write(component, input, expected);
  }
}

function press(component: Component, ...keys: ReadonlyArray<string>) {
  for (const key of keys) {
    component.handleInput?.(key);
  }
}

function navigate(
  component: Component,
  model: MenuModel,
  key: string,
  delta: number,
  page = false,
) {
  press(component, key);
  model.move(delta, page);
}

function guidedEdits(component: Component, model: MenuModel, hit: Witness) {
  navigate(component, model, PAGE_DOWN, 1, true);
  model.toggle(component, ENTER);
  checkRows(component, model);
  hit("paged-confirm-no-render");
  model.toggle(component, " ");
  checkRows(component, model);
  hit("save-fail-then-success");
  model.toggle(component, ENTER);
  checkRows(component, model);
  model.toggle(component, ENTER);
  checkRows(component, model);
  hit("return-default");
}

function guidedSearch(component: Component, model: MenuModel, hit: Witness, width: number) {
  press(component, "pick");
  model.search("pick");
  model.write(component, " ");
  model.search("pick ");
  assert.ok(
    component
      .render(model.width)
      .some((line) => stripVTControlCharacters(line).includes("> pick ")),
  );
  hit("space-in-query");
  navigate(component, model, DOWN, 1);
  model.width = width;
  checkRows(component, model);
  model.toggle(component, ENTER);
  checkRows(component, model);
  model.toggle(component, ENTER);
  checkRows(component, model);
  hit("resize-confirm");
  hit("filtered-enter");
}

type Rule = (component: Component, model: MenuModel) => void;
const rules = {
  up: (c, m) => {
    navigate(c, m, UP, -1);
  },
  down: (c, m) => {
    navigate(c, m, DOWN, 1);
  },
  pageUp: (c, m) => {
    navigate(c, m, PAGE_UP, -1, true);
  },
  pageDown: (c, m) => {
    navigate(c, m, PAGE_DOWN, 1, true);
  },
  enter: (c, m) => {
    m.toggle(c, ENTER);
  },
  space: (c, m) => {
    if (m.query === "") {
      m.toggle(c, " ");
    } else {
      m.write(c, " ");
      m.search(`${m.query} `);
    }
  },
  filter: (c, m) => {
    press(c, "pick");
    m.search(`${m.query}pick`);
  },
  escape: (c, m) => {
    press(c, ESC);
    if (m.query === "") {
      press(c, ENTER);
    }
    m.search("");
  },
  resize: (c, m) => {
    m.width = m.width === 70 ? 95 : 70;
    m.height = m.height === 17 ? 18 : 17;
    checkRows(c, m);
  },
} satisfies Record<string, Rule>;

function checkGlobal(component: Component, model: MenuModel, hit: Witness) {
  press(component, ENTER);
  const render = () => stripVTControlCharacters(component.render(model.width).join("\n"));
  assert.match(render(), /AGENTS\.md\s+Off/u);
  model.write(component, ENTER, [model.fixture.global, "default", "global"]);
  assert.match(render(), /AGENTS\.md\s+Off/u);
  model.write(component, ENTER, [model.fixture.global, "default", "global"]);
  assert.match(render(), /AGENTS\.md\s+Always on/u);
  model.write(component, " ");
  hit("read-only-no-write");
  press(component, ESC, DOWN, DOWN, DOWN, ENTER);
}

function drawTrace(tc: TestCase) {
  const keys: ReadonlyArray<keyof typeof rules> = [
    "up",
    "down",
    "pageUp",
    "pageDown",
    "enter",
    "space",
    "filter",
    "escape",
    "resize",
  ];
  return tc.draw(arrays(sampledFrom(keys), { maxSize: 12 }), "additional keys");
}

function dialogDriver(model: MenuModel) {
  const { store, skills, global } = model.fixture;
  const run = skillsCommand(store);
  const tui = testTui();
  Object.defineProperty(tui.terminal, "rows", { get: () => model.height });
  tui.requestRender = () => undefined;
  const notifications: Array<string> = [];
  const closes: Array<true> = [];
  const open = async (act: (c: Component) => void) =>
    run.handler("", {
      cwd,
      mode: "tui",
      getSystemPromptOptions: () => ({
        cwd,
        skills,
        contextFiles: [{ path: global, content: "" }],
      }),
      ui: {
        notify: (text) => notifications.push(text),
        custom: async (factory) => {
          act(
            await factory(tui, testTheme(), testKeybindings(), () => {
              closes.push(true);
            }),
          );
        },
      },
    });
  return { open, notifications, closes };
}

async function drive(tc: TestCase, hit: Witness) {
  const count = tc.draw(integers({ minValue: 9, maxValue: 12 }), "skill count");
  const model = new MenuModel(makeFixture(count, count - 1));
  const width = tc.draw(integers({ minValue: 55, maxValue: 95 }), "resized columns");
  const trace = drawTrace(tc);
  const { open, notifications, closes } = dialogDriver(model);
  await open((component) => {
    checkGlobal(component, model, hit);
    guidedEdits(component, model, hit);
    guidedSearch(component, model, hit, width);
    for (const key of trace) {
      tc.note(`${key}: query=${model.query}; row=${model.row()?.name}`);
      rules[key](component, model);
      checkRows(component, model);
    }
    press(component, ...(model.query === "" ? [ESC, ESC] : [ESC, ESC, ESC]));
  });
  assert.deepEqual(closes, [true]);
  model.search("");
  model.height = 12 + count;
  await open((component) => {
    press(component, DOWN, DOWN, DOWN, ENTER);
    checkRows(component, model);
    hit("reopened");
  });
  assert.equal(notifications.length, Math.ceil(model.attempts / 2));
}

describe("skills menu properties", () => {
  test(
    "commits only the selected editable choice across key traces and save failures",
    async () => {
      initTheme();
      await reachRun(propertySettings(), labels, drive);
    },
    propertyTimeout(5000),
  );
});
