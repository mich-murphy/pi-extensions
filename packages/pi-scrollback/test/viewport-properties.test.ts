import assert from "node:assert/strict";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import {
  arrays,
  booleans,
  integers,
  record,
  sampledFrom,
  tuples,
} from "@hegeldev/hegel/generators";
import { describe, test } from "vitest";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { createHostAdapter } from "../host";
import {
  numberedRows,
  plainRow,
  propertyTui,
  propertyViewport,
} from "./fixtures/property-viewport";

const settings = propertySettings(100);
const timeout = propertyTimeout(5000, 100);
const width = 40;

function mountedViewport(dockRows = 3) {
  const f = propertyViewport("earlier", dockRows);
  const { tui } = propertyTui();
  tui.setLayoutRoot(f.root);
  const adapter = createHostAdapter(tui, (text) => text);

  return { ...f, dispose: adapter.dispose };
}

const movement = record({
  kind: sampledFrom(["start", "end", "absolute", "relative"] as const),
  value: integers({ minValue: -45, maxValue: 45 }),
});

type Viewport = ReturnType<typeof mountedViewport>;

function checkMovement(
  f: Viewport,
  rows: number,
  dockRows: number,
  kind: "start" | "end" | "absolute" | "relative",
  value: number,
) {
  const { transcript } = f;
  const length = f.document.render(width).length;
  const max = Math.max(0, length - transcript.viewportHeight);
  const targets = { start: 0, end: max, absolute: value, relative: transcript.scrollTop + value };
  const actions = {
    start: () => {
      transcript.scrollToStart();
    },
    end: () => {
      transcript.scrollToEnd();
    },
    absolute: () => {
      transcript.scrollTo(value);
    },
    relative: () => transcript.scrollBy(value),
  };
  actions[kind]();
  const requested = Math.max(0, Math.min(max, targets[kind]));
  const lines = f.render(width, rows);
  const hasHeader = lines[0]?.startsWith("❯ ") ?? false;
  const available = rows - dockRows - Number(hasHeader);
  const bound = Math.max(0, length - available);
  const expected = requested === max ? bound : Math.min(requested, bound);
  assert.equal(
    transcript.scrollTop,
    expected,
    "adapter must not move the requested transcript top",
  );
  assert.equal(transcript.viewportHeight, available);
  assert.deepEqual(lines.slice(-dockRows), numberedRows("dock-", dockRows).split("\n"));

  return hasHeader;
}

function driveMovement(tc: TestCase, hit: (label: string) => void) {
  const dock = tc.draw(integers({ minValue: 3, maxValue: 5 }), "dock rows");
  const free = tc.draw(integers({ minValue: 5, maxValue: 12 }), "transcript rows");
  const overflow = tc.draw(sampledFrom([0, 1, 10, 30]), "native overflow");
  const moves = tc.draw(arrays(movement, { maxSize: 8 }), "native movements");
  const f = mountedViewport(dock);
  const promptHeight = f.prompt.render(width).length;
  f.output.setText(numberedRows("answer-", free + overflow - promptHeight));

  try {
    f.render(width, dock + free);
    assert.equal(
      f.transcript.scrollTop,
      overflow,
      "installation leaves the initial live view alone",
    );
    if (overflow === 0) {
      hit("no overflow");
    }
    if (overflow === 1) {
      hit("one row overflow");
    }
    if (checkMovement(f, dock + free, dock, "absolute", promptHeight)) {
      hit("show on movement");
    }
    for (const { kind, value } of moves) {
      checkMovement(f, dock + free, dock, kind, value);
    }
  } finally {
    f.dispose();
  }
}

function checkAppend(f: Viewport, count: number, rows: number, following: boolean) {
  const oldTop = f.transcript.scrollTop;
  const expectedTopLine = plainRow(f.document.render(width)[oldTop] ?? "");
  f.output.setText(numberedRows("answer-", count));
  const lines = f.render(width, rows);

  if (following) {
    assert.equal(f.transcript.isFollowingEnd, true);
    assert.equal(f.transcript.scrollTop, f.document.render(width).length - (rows - 3));
    assert.equal(lines.at(-4), `answer-${count - 1}`, "newest output visible with no reserved row");
    assert.ok(!lines.some((line) => line.startsWith("❯ ")));
  } else {
    assert.equal(f.transcript.scrollTop, oldTop, "append must not reattach a historical reader");
    assert.deepEqual(lines.slice(0, 2), ["❯ earlier", expectedTopLine]);
  }
}

function driveGrowth(tc: TestCase, hit: (label: string) => void) {
  const rows = tc.draw(integers({ minValue: 8, maxValue: 18 }), "rows");
  const chunks = tc.draw(
    arrays(integers({ minValue: 1, maxValue: 6 }), { minSize: 2, maxSize: 4 }),
    "append counts",
  );
  const f = mountedViewport();
  let count = 140 - f.prompt.render(width).length;
  f.output.setText(numberedRows("answer-", count));

  try {
    f.render(width, rows);
    f.transcript.scrollBy(-1);
    f.render(width, rows);
    f.transcript.scrollBy(1);
    f.render(width, rows);
    tc.note(
      `Appending from top ${f.transcript.scrollTop} in a ${f.transcript.viewportHeight}-row transcript`,
    );
    assert.equal(140 - f.transcript.viewportHeight - f.transcript.scrollTop, 1);
    hit("append at one-row gap");
    for (const added of chunks) {
      count += added;
      checkAppend(f, count, rows, false);
    }
    f.transcript.scrollToEnd();
    checkAppend(f, count + 1, rows, true);
  } finally {
    f.dispose();
  }
}

function resizeFrame(
  f: Viewport,
  columns: number,
  rows: number,
  header: string | undefined,
  dock: number,
) {
  f.repaint.mockClear();
  const settled = f.render(columns, rows);
  const top = f.transcript.scrollTop;
  const allocation = rows - dock - Number(header !== undefined);
  const input = f.document.render(columns);
  assert.equal(f.transcript.viewportHeight, allocation);
  assert.equal(settled[0], header ?? plainRow(input[top] ?? ""));
  assert.equal(settled[Number(header !== undefined)], plainRow(input[top] ?? ""));
  assert.deepEqual(settled.slice(-dock), numberedRows("dock-", dock).split("\n"));
  assert.deepEqual(f.render(columns, rows), settled, "unchanged follow-up frame must be stable");
  assert.equal(f.transcript.scrollTop, top);
  assert.equal(f.repaint.mock.calls.length, 0, "visibility must not queue a repaint");
}

function driveResize(tc: TestCase, hit: (label: string) => void) {
  const rows = tc.draw(integers({ minValue: 9, maxValue: 14 }), "rows");
  const columns = tc.draw(integers({ minValue: 12, maxValue: 18 }), "columns");
  const dock = tc.draw(integers({ minValue: 4, maxValue: 6 }), "grown dock");
  const f = mountedViewport();
  f.output.setText(numberedRows("first wide reply with wrap ", 6));
  const latest = new UserMessageComponent("latest");
  const tail = new Text(numberedRows("tail-", 20), 0, 0);
  f.document.addChild(latest);
  f.document.addChild(tail);

  try {
    f.render(width, rows);
    const historical =
      f.prompt.render(width).length + f.output.render(width).length + latest.render(width).length;
    tc.note(`Reflow moves top ${historical} so the same text stays under its own prompt`);
    f.transcript.scrollTo(historical);
    resizeFrame(f, width, rows, "❯ latest", 3);
    resizeFrame(f, columns, rows, "❯ latest", 3);
    assert.ok(f.transcript.scrollTop > historical, "narrower text above must push the top down");
    assert.equal(plainRow(f.document.render(columns)[f.transcript.scrollTop] ?? ""), "tail-0");
    hit("reflow keeps owner");

    f.transcript.scrollToEnd();
    f.transcript.scrollBy(-2);
    resizeFrame(f, columns, rows, "❯ latest", 3);
    f.editor.setText(numberedRows("dock-", dock));
    resizeFrame(f, columns, dock + 1, undefined, dock);
    hit("shown to one transcript row");

    const previous = f.transcript.scrollTop;
    tail.setText("tail-0");
    resizeFrame(f, columns, rows, undefined, dock);
    const bound = f.document.render(columns).length - (rows - dock);
    assert.ok(previous > bound, "shrink must cross the new bottom bound");
    assert.equal(f.transcript.scrollTop, bound);
    assert.equal(f.transcript.isFollowingEnd, true);
    hit("shrink clamps");
  } finally {
    f.dispose();
  }
}

const resizeStep = record({
  columns: integers({ minValue: 12, maxValue: 90 }),
  keepsWidth: booleans(),
  rows: integers({ minValue: 1, maxValue: 24 }),
  height: sampledFrom(["any", "near the end", "one row more"] as const),
  offset: integers({ minValue: -2, maxValue: 2 }),
  grow: integers({ minValue: 0, maxValue: 4 }),
  move: integers({ minValue: -40, maxValue: 40 }),
  moves: booleans(),
});

function conversation(turns: ReadonlyArray<readonly [number, number]>, attached: boolean) {
  const f = propertyViewport("turn 0");
  f.document.clear();
  const prompts: Array<Component> = turns.map(([words, lines], turn) => {
    const prompt = new UserMessageComponent(`turn ${turn}${" word".repeat(words)}`);
    f.document.addChild(prompt);
    const reply = Array.from(
      { length: lines },
      (_, line) => `reply ${turn} ${line}${" text that wraps".repeat(line % 4)}`,
    );
    f.document.addChild(new Text(reply.join("\n"), 0, 0));
    return prompt;
  });
  const { tui } = propertyTui();
  tui.setLayoutRoot(f.root);
  const adapter = attached ? createHostAdapter(tui, (text) => text) : undefined;
  return { ...f, prompts, dispose: () => adapter?.dispose() };
}

type Conversation = ReturnType<typeof conversation>;

function promptAbove(f: Conversation, columns: number): number | undefined {
  const top = f.transcript.scrollTop;
  let row = 0;
  let owner: { turn: number; lastText: number } | undefined;
  for (const child of f.document.children) {
    const turn = f.prompts.indexOf(child);
    const lines = child.render(columns).map((line) => plainRow(line));
    if (turn >= 0 && row <= top) {
      owner = { turn, lastText: row + lines.findLastIndex((line) => line.trim() !== "") };
    }
    row += lines.length;
  }
  return owner !== undefined && owner.lastText < top ? owner.turn : undefined;
}

function checkOwner(f: Conversation, columns: number, rows: number) {
  const lines = f.render(columns, rows);
  const { transcript } = f;
  const shown = /^❯ turn (?<turn>\d+)/u.exec(lines[0] ?? "")?.groups?.turn;
  const above = promptAbove(f, columns);
  const atEnd =
    transcript.scrollTop + transcript.viewportHeight >= f.document.render(columns).length;
  const roomForHeader = rows - 3 >= 2;
  if (shown === undefined) {
    assert.ok(
      above === undefined || atEnd || !roomForHeader,
      `prompt ${above} is above the top but has no header`,
    );
  } else {
    assert.equal(Number(shown), above, "the header must name the prompt above the top row");
  }
  return shown !== undefined;
}

const reflowLabels = [
  "header after reflow",
  "top moved by reflow",
  "same place as plain Pi",
  "held at the end without following",
  "no room for a header",
  "grown while resizing",
] as const;

type ReflowHit = (label: (typeof reflowLabels)[number]) => void;

type ResizeStep = {
  readonly columns: number;
  readonly keepsWidth: boolean;
  readonly rows: number;
  readonly height: "any" | "near the end" | "one row more";
  readonly offset: number;
  readonly grow: number;
  readonly move: number;
  readonly moves: boolean;
};

type Size = { readonly columns: number; readonly rows: number };

function growOutput(views: ReadonlyArray<Conversation>, grow: number, hit: ReflowHit) {
  if (grow === 0) {
    return;
  }
  for (const { document } of views) {
    document.addChild(new Text(numberedRows("grown text that wraps ", grow), 0, 0));
  }
  hit("grown while resizing");
}

function nextSize(step: ResizeStep, size: Size, plain: Conversation): Size {
  const columns = step.keepsWidth ? size.columns : step.columns;
  const toEnd = plain.document.render(columns).length - plain.transcript.scrollTop + 3;
  const rows = {
    any: step.rows,
    "near the end": Math.max(1, toEnd + step.offset),
    "one row more": size.rows + 1,
  }[step.height];
  return { columns, rows };
}

function assertMatchesPlain(
  f: Conversation,
  plain: Conversation,
  columns: number,
  hit: ReflowHit,
): boolean {
  const following = f.transcript.isFollowingEnd;
  const { isFollowingEnd: plainFollowing, scrollTop, viewportHeight } = plain.transcript;
  assert.ok(!following || plainFollowing, "the header must not make Pi follow the output");
  if (following !== plainFollowing) {
    return false;
  }
  assert.equal(f.transcript.scrollTop, scrollTop, "Pi alone picks the top");
  hit("same place as plain Pi");
  if (!plainFollowing && scrollTop === plain.document.render(columns).length - viewportHeight) {
    hit("held at the end without following");
  }
  return true;
}

function checkResizedFrame(
  f: Conversation,
  { columns, rows }: Size,
  moved: boolean,
  hit: ReflowHit,
) {
  const before = f.transcript.scrollTop;
  if (rows < 5) {
    hit("no room for a header");
  }
  if (checkOwner(f, columns, rows)) {
    hit("header after reflow");
  }
  if (!moved && f.transcript.scrollTop !== before) {
    hit("top moved by reflow");
  }
}

function driveReflow(tc: TestCase, hit: ReflowHit) {
  const turns = tc.draw(
    arrays(
      tuples(integers({ minValue: 0, maxValue: 12 }), integers({ minValue: 1, maxValue: 30 })),
      { minSize: 1, maxSize: 5 },
    ),
    "turns (extra prompt words, reply lines)",
  );
  const start = tc.draw(integers({ minValue: 0, maxValue: 150 }), "starting row");
  const steps = tc.draw(arrays(resizeStep, { minSize: 1, maxSize: 6 }), "resizes");
  const f = conversation(turns, true);
  const plain = conversation(turns, false);
  const views = [f, plain];
  let together = true;
  let size: Size = { columns: width, rows: 12 };

  try {
    for (const view of views) {
      view.render(width, 12);
      view.transcript.scrollTo(start);
      view.render(width, 12);
    }
    for (const step of steps) {
      growOutput(views, step.grow, hit);
      size = nextSize(step, size, plain);
      tc.note(`resize to ${size.columns}x${size.rows}`);
      for (const { transcript } of step.moves ? views : []) {
        transcript.scrollBy(step.move);
      }
      checkResizedFrame(f, size, step.moves, hit);
      plain.render(size.columns, size.rows);
      together &&= assertMatchesPlain(f, plain, size.columns, hit);
    }
  } finally {
    f.dispose();
    plain.dispose();
  }
}

describe("scroll viewport properties", () => {
  test("a resize that reaches the end doesn't start following new output", () => {
    const f = conversation([[0, 21]], true);
    const plain = conversation([[0, 21]], false);
    try {
      for (const view of [f, plain]) {
        view.render(60, 12);
        view.transcript.scrollTo(10);
        view.render(60, 12);
        view.render(61, 17);
        view.render(61, 18);
        view.document.addChild(new Text(numberedRows("new-", 5), 0, 0));
        view.render(61, 18);
        assert.equal(view.transcript.isFollowingEnd, false);
        assert.equal(view.transcript.scrollTop, 9);
      }
    } finally {
      f.dispose();
      plain.dispose();
    }
  });

  test("a resize through a two-row terminal and back keeps the right header", () => {
    const f = conversation(
      [
        [0, 14],
        [0, 30],
      ],
      true,
    );
    try {
      f.render(width, 12);
      f.transcript.scrollTo(14);
      assert.match(f.render(width, 12).join("\n"), /^❯ turn 0/u);
      f.render(14, 2);
      assert.match(f.render(width, 12).join("\n"), /^❯ turn 0/u);
    } finally {
      f.dispose();
    }
  });

  test(
    "the first frame after any resize names the prompt above the top row and leaves the top to Pi",
    async () => reachRun(settings, reflowLabels, driveReflow),
    timeout,
  );

  test(
    "the sticky row preserves intended native position and the dock",
    async () =>
      reachRun(settings, ["no overflow", "one row overflow", "show on movement"], driveMovement),
    timeout,
  );

  test(
    "growing output preserves the historical view until returning to live",
    async () => reachRun(settings, ["append at one-row gap"], driveGrowth),
    timeout,
  );

  test(
    "resize and shrink settle with the clamped prompt owner and stable allocation",
    async () =>
      reachRun(
        settings,
        ["reflow keeps owner", "shown to one transcript row", "shrink clamps"],
        driveResize,
      ),
    timeout,
  );
});
