import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers } from "@hegeldev/hegel/generators";
import { Result } from "effect";
import { describe, expect, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { testKeybindings, testTheme, testTui } from "../../../test-support/pi-tui";
import { registerPiSkills } from "../index";
import type { ToggleDialogFactory, ToggleHandlers, ToggleRegistration } from "../index";
import { ToggleStateFile } from "../state";
import {
  fixtureGit,
  withDiscoveryDirectory,
  writeDiscoveryFile,
} from "./discovery-property-fixture";
import { guardCall } from "./policy-property-fixture";

const tracked = ["a docs/AGENTS.override.md", "web/AGENTS.md", "z/CLAUDE.md"];
const nearMatch = "near/NOTAGENTS.md";
const untracked = "untracked/CLAUDE.md";
const loaded = "web/AGENTS.md";
const labels = [
  "tracked-path-with-space",
  "loaded-and-listed",
  "near-match-and-untracked",
  "git-error",
  "nested-disable-without-prompt-change",
] as const;

function nestedFixture(root: string) {
  const checkout = join(root, "checkout");
  for (const path of [...tracked, nearMatch, untracked]) {
    writeDiscoveryFile(join(checkout, path), "# Fixture instruction body");
  }
  fixtureGit(root, checkout, ["init", "-q"]);
  fixtureGit(root, checkout, ["add", "--", ...tracked, nearMatch]);
  const gitArgs = [
    "ls-files",
    "-z",
    "--",
    "*AGENTS.md",
    "*AGENTS.MD",
    "*AGENTS.override.md",
    "*CLAUDE.md",
    "*CLAUDE.MD",
  ];
  const paths = fixtureGit(root, checkout, gitArgs).split("\0").filter(Boolean);
  return { checkout, gitArgs, paths, statePath: join(root, "state.json") };
}

function drawNested(tc: TestCase, paths: ReadonlyArray<string>) {
  const loadedByPi = tc.draw(booleans(), "Pi loaded the cwd instruction");
  const gitFailed = tc.draw(booleans(), "ls-files failed");
  const output = [...paths, loaded].map((path) => ({
    path,
    rank: tc.draw(integers({ minValue: 0, maxValue: 12 })),
  }));
  const stdout = `${output
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ path }) => path)
    .join("\0")}\0`;
  const expected = [
    ...(loadedByPi ? [loaded] : []),
    ...(gitFailed ? [] : tracked.filter((path) => !loadedByPi || path !== loaded)),
  ];
  const choices = expected.filter((path) => !loadedByPi || path !== loaded);
  const toggle =
    choices.length === 0
      ? undefined
      : tc.draw(integers({ minValue: 0, maxValue: choices.length - 1 }));
  return {
    loadedByPi,
    gitFailed,
    stdout,
    expected,
    selected: toggle === undefined ? undefined : choices[toggle],
  };
}

type Draw = ReturnType<typeof drawNested>;

async function renderNestedMenu(factory: ToggleDialogFactory, draw: Draw) {
  const component = await factory(testTui(), testTheme(), testKeybindings(), () => undefined);
  for (const key of ["\u001b[B", "\u001b[B", "\r"]) {
    component.handleInput?.(key);
  }
  assertMenuRows(component, draw.expected);
  toggleMenuRow(component, draw);
}

function assertMenuRows(component: Component, expected: ReadonlyArray<string>) {
  const text = stripVTControlCharacters(component.render(120).join("\n"));
  for (const candidate of [...tracked, nearMatch, untracked]) {
    const occurrences = text.split(candidate).length - 1;
    assert.equal(occurrences, expected.includes(candidate) ? 1 : 0, candidate);
  }
}

function toggleMenuRow(component: Component, draw: Draw) {
  const index = draw.selected === undefined ? -1 : draw.expected.indexOf(draw.selected);
  if (index >= 0) {
    for (let step = 0; step < index; step += 1) {
      component.handleInput?.("\u001b[B");
    }
    component.handleInput?.(" ");
  }
}

function nestedBindings(draw: Draw, store: ToggleStateFile) {
  let command: Parameters<ToggleRegistration["registerCommand"]>[1] | undefined;
  const handlers: Partial<ToggleHandlers> = {};
  const execCalls: Array<readonly [string, ReadonlyArray<string>]> = [];
  registerPiSkills(
    {
      on: <K extends keyof ToggleHandlers>(name: K, handler: ToggleHandlers[K]) => {
        handlers[name] = handler;
      },
      registerCommand: (_name, settings) => {
        command = settings;
      },
      getCommands: () => [],
      exec: async (name, args) => {
        execCalls.push([name, args]);
        return {
          stdout: draw.stdout,
          code: draw.gitFailed ? 1 : 0,
          stderr: "",
          killed: false,
          truncated: false,
        };
      },
    },
    store,
    () => undefined,
  );
  const { before_agent_start: prompt, tool_call: tool, session_shutdown: close } = handlers;
  assert.ok(command && prompt && tool && close);
  return { open: command.handler, prompt, tool, close, execCalls };
}

async function assertNested(fixture: ReturnType<typeof nestedFixture>, draw: Draw) {
  const { checkout, statePath } = fixture;
  rmSync(statePath, { force: true });
  const cwd = join(checkout, "web");
  const contextFiles = draw.loadedByPi
    ? [{ path: join(checkout, loaded), content: "Original Pi body" }]
    : [];
  const options = { cwd, sections: {}, skills: [], contextFiles };
  const store = new ToggleStateFile(statePath);
  const hooks = nestedBindings(draw, store);
  let rendered = false;
  const ui = {
    notify: () => undefined,
    custom: async (factory: ToggleDialogFactory) => {
      rendered = true;
      await renderNestedMenu(factory, draw);
    },
  };
  try {
    await hooks.open("", { cwd, mode: "tui", getSystemPromptOptions: () => options, ui });
    assert.deepEqual(hooks.execCalls, [["git", ["-C", checkout, ...fixture.gitArgs]]]);
    assert.equal(rendered, draw.expected.length > 0);
    const state = store.load();
    assert.ok(Result.isSuccess(state));
    const choices = [...state.success.repositories.values()].flatMap((entries) => [...entries]);
    assert.deepEqual(choices, draw.selected === undefined ? [] : [[draw.selected, "disabled"]]);
    await assertNestedReads(hooks, checkout, options, draw);
  } finally {
    hooks.close();
  }
}

async function assertNestedReads(
  hooks: ReturnType<typeof nestedBindings>,
  checkout: string,
  options: NonNullable<Parameters<ToggleHandlers["before_agent_start"]>[0]["systemPromptOptions"]>,
  draw: Draw,
) {
  const ctx = {
    ui: { notify: () => undefined },
    model: undefined,
    sessionManager: {
      getSessionId: () => "nested-property",
      buildSessionProjection: () => ({ entries: [], messages: [] }),
    },
  };
  assert.equal(
    hooks.prompt({ systemPrompt: "Base prompt", systemPromptOptions: options }, ctx),
    undefined,
  );
  assert.deepEqual(
    options.contextFiles,
    draw.loadedByPi ? [{ path: join(checkout, loaded), content: "Original Pi body" }] : [],
  );
  const call = guardCall(options.cwd, hooks.tool);
  for (const path of [...tracked, nearMatch, untracked]) {
    const result = await call({ toolName: "read", input: { path: join(checkout, path) } }, null);
    assert.equal(result?.block ?? false, path === draw.selected, path);
  }
}

function markNested(draw: Draw, hit: (label: (typeof labels)[number]) => void) {
  hit("near-match-and-untracked");
  hit(draw.gitFailed ? "git-error" : "tracked-path-with-space");
  if (!draw.gitFailed && draw.loadedByPi) {
    hit("loaded-and-listed");
  }
  if (draw.selected !== undefined) {
    hit("nested-disable-without-prompt-change");
  }
}

describe("nested instruction inventory properties", () => {
  test(
    "menu tracks supported indexed instructions and saves read choices only",
    async () => {
      initTheme();
      const hits = await withDiscoveryDirectory(async (root) => {
        const fixture = nestedFixture(root);
        return reachRun(propertySettings(70), labels, async (tc, hit) => {
          const draw = drawNested(tc, fixture.paths);
          await assertNested(fixture, draw);
          markNested(draw, hit);
        });
      });
      expect(hits.size).toBe(labels.length);
    },
    propertyTimeout(5000, 70),
  );
});
