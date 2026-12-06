import assert from "node:assert/strict";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { arrays, integers, record, sampledFrom } from "@hegeldev/hegel/generators";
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
  f.render(columns, rows);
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
    tc.note(`Reflow keeps numeric top ${historical} while the owning turn changes`);
    f.transcript.scrollTo(historical);
    resizeFrame(f, width, rows, "❯ latest", 3);
    resizeFrame(f, columns, rows, "❯ earlier", 3);
    assert.equal(f.transcript.scrollTop, historical);
    hit("reflow changes owner");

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

describe("scroll viewport properties", () => {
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
        ["reflow changes owner", "shown to one transcript row", "shrink clamps"],
        driveResize,
      ),
    timeout,
  );
});
