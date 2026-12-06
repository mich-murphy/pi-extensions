import assert from "node:assert/strict";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Container, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { initTheme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme";
import { reachRun } from "../../../test-support/hegel-reach";
import {
  assertHegel,
  propertySettings,
  propertyTimeout,
} from "../../../test-support/hegel-settings";
import { selectPrompt } from "../context";
import { promptIndexCache } from "../host";

initTheme("dark");

const settings = propertySettings(100);
const WORDS = ["alpha", "beta beta", "", "gamma\ndelta", "same"] as const;

const OPERATIONS = [
  "append-user",
  "append-text",
  "grow-text",
  "edit-text",
  "remove",
  "replace-user",
  "retext-user",
  "width",
  "nest",
] as const;

function draw<T>(tc: TestCase, values: ReadonlyArray<T>, label: string): T | undefined {
  const index = tc.draw(integers({ minValue: -1, maxValue: values.length - 1 }), label);

  return values[index];
}

type Made = { readonly texts: Array<Text>; readonly users: Array<UserMessageComponent> };

function addUser(made: Made, parent: Container, word: string): void {
  const user = new UserMessageComponent(word);
  made.users.push(user);
  parent.addChild(user);
}

function addText(made: Made, parent: Container, body: string): void {
  const text = new Text(body, 0, 0);
  made.texts.push(text);
  parent.addChild(text);
}

type Step = {
  readonly tc: TestCase;
  readonly document: Container;
  readonly made: Made;
  readonly word: string;
  readonly width: number;
};

function setLastText(step: Step, body: string): number {
  const index = step.tc.draw(integers({ minValue: -3, maxValue: -1 }), "text");
  step.made.texts.at(index)?.setText(body);

  return step.width;
}

function removeChild(step: Step): number {
  const child = draw(step.tc, step.document.children, "removed");

  if (child !== undefined) {
    step.document.removeChild(child);
  }

  return step.width;
}

function replaceUser(step: Step): number {
  const maxValue = step.document.children.length;
  const at = step.tc.draw(integers({ minValue: 0, maxValue }), "at");
  const user = new UserMessageComponent(step.word);
  step.made.users.push(user);
  step.document.children.splice(at, 1, user);

  return step.width;
}

function retextUser(step: Step): number {
  const user = draw<Component>(step.tc, step.made.users, "user");

  if (user !== undefined) {
    Reflect.set(user, "text", `${step.word} renamed`);
    addText(step.made, step.document, "after rename");
  }

  return step.width;
}

function nest(step: Step): number {
  const inner = new Container();
  addUser(step.made, inner, step.word);
  addText(step.made, inner, "nested output");
  step.document.addChild(inner);

  return step.width;
}

const HANDLERS: Record<(typeof OPERATIONS)[number], (step: Step) => number> = {
  "append-user": (step) => {
    addUser(step.made, step.document, step.word);

    return step.width;
  },
  "append-text": (step) => {
    addText(step.made, step.document, `${step.word}\nout`);

    return step.width;
  },
  "grow-text": (step) => setLastText(step, `more\n${step.word}\nmore ${step.word}`),
  "edit-text": (step) => setLastText(step, step.word),
  remove: removeChild,
  "replace-user": replaceUser,
  "retext-user": retextUser,
  width: (step) => draw(step.tc, [20, 30, 40], "width") ?? step.width,
  nest,
};

function edit(tc: TestCase, document: Container, width: number, made: Made): number {
  const operation = tc.draw(sampledFrom([...OPERATIONS]), "operation");
  const word = tc.draw(sampledFrom([...WORDS]), "word");

  return HANDLERS[operation]({ tc, document, made, word, width });
}

type Leaf = { component: Component; label?: string };

function structuralPrompts(leaves: ReadonlyArray<Leaf>, width: number) {
  let offset = 0;

  return leaves.flatMap(({ component, label }) => {
    const lines = component.render(width);
    const start = offset;
    offset += lines.length;
    const last = lines.findLastIndex((line) => stripTerminalSequences(line).trim() !== "");

    return label === undefined || lines.length === 0
      ? []
      : [{ start, lastText: last < 0 ? -1 : start + last, text: label }];
  });
}

function assertOwners(f: ReturnType<typeof ownerDocument>, leaves: Array<Leaf>, width: number) {
  const { document, index } = f;
  const expected = structuralPrompts(leaves, width);
  const got = index(document, document.render(width), width);
  assert.deepEqual(
    got.map(({ start, lastText, text }) => ({ start, lastText, text })),
    expected,
  );

  for (const { lastText, text } of expected) {
    assert.equal(selectPrompt(got, lastText), undefined, "visible owner must not be duplicated");
    assert.equal(selectPrompt(got, lastText + 1), text, "first row past the actual user text");
  }
}

function ownerDocument(word: string) {
  const placeholder = `same display ${word} `.repeat(3).trim();
  const first = new UserMessageComponent(`first  ${word}`, undefined, 1, [() => placeholder]);
  const second = new UserMessageComponent(`second ${word}`, undefined, 1, [() => placeholder]);
  const blank = new UserMessageComponent("");
  const filler = new Text(placeholder, 0, 0);
  const nested = new Container();
  const document = new Container();
  nested.addChild(blank);
  nested.addChild(first);
  document.addChild(nested);
  document.addChild(filler);
  document.addChild(second);

  return { document, nested, blank, first, second, filler, index: promptIndexCache() };
}

function checkOwnerEdits(tc: TestCase, hit: (label: string) => void): void {
  const word = tc.draw(sampledFrom(["alpha", "beta", "delta"]), "source word");
  const narrow = tc.draw(integers({ minValue: 12, maxValue: 24 }), "reflow width");
  const f = ownerDocument(word);
  const { document, nested, blank, first, second, filler } = f;
  const firstLeaf = { component: first, label: `first ${word}` };
  const secondLeaf = { component: second, label: `second ${word}` };
  const leaves = [{ component: blank }, firstLeaf, { component: filler }, secondLeaf];

  assert.deepEqual(first.render(64), second.render(64));
  hit("distinct source, same render");
  assert.deepEqual(blank.render(64), []);
  hit("blank before valid");
  assertOwners(f, leaves, 64);

  Reflect.set(first, "text", `renamed\n\t${word}`);
  firstLeaf.label = `renamed ${word}`;
  const appended = { component: new Text("appended output", 0, 0) };
  document.addChild(appended.component);
  assertOwners(f, [...leaves, appended], 64);
  document.removeChild(nested);
  document.addChild(nested);
  assert.ok(first.render(narrow).length > first.render(64).length);
  assertOwners(
    f,
    [{ component: filler }, secondLeaf, appended, { component: blank }, firstLeaf],
    narrow,
  );
  hit("nested reflow");
}

describe("prompt index properties", () => {
  test(
    "the prompt owner follows component order rather than identical rendered text",
    async () =>
      reachRun(
        settings,
        ["distinct source, same render", "blank before valid", "nested reflow"],
        checkOwnerEdits,
      ),
    propertyTimeout(5000, 100),
  );
  test("the incremental prompt index equals a full rebuild after every edit", () => {
    assertHegel(settings, (tc) => {
      const document = new Container();
      const incremental = promptIndexCache();
      const steps = tc.draw(integers({ minValue: 1, maxValue: 30 }), "steps");
      let width = 40;
      const made: Made = { texts: [], users: [] };

      for (let step = 0; step < steps; step++) {
        width = edit(tc, document, width, made);
        const lines = document.render(width);
        const got = incremental(document, lines, width);
        assert.deepEqual(got, promptIndexCache()(document, lines, width));
      }
    });
  });
});
