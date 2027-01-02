import type { State } from "@antithesishq/bombadil/terminal";
import { describe, expect, test } from "vitest";
import { readScreen } from "./bombadil/peers-screen.ts";
import { settledScreens } from "./bombadil/settled-screen.ts";

const PAGE_DOWN = "\u001B[6~";

function sample(
  probe: string,
  handled: number,
  lastAction: State["lastAction"] = null,
  drawnAt = "80x20",
): Pick<State, "grid" | "lastAction"> {
  const rows = [`input-handled:${handled} ${drawnAt}`, `probe:${probe}`];
  const grid = {
    size: { columns: 80, rows: 20 },
    row: () => [],
    rowText: (index: number) => rows[index] ?? "",
  };
  return { grid, lastAction };
}

const typed = (text: string) => ({ TypeText: text });

describe("settled Bombadil screens", () => {
  test("keeps the previous screen until Pi has handled the key", () => {
    const read = settledScreens(readScreen);
    read(sample("before", 3));
    expect(read(sample("half drawn", 3, typed("\r")))).toMatchObject({
      settled: false,
      pressed: null,
      screen: { probe: "probe:before" },
    });
    expect(read(sample("after", 4, { Wait: {} }))).toMatchObject({
      settled: true,
      pressed: "\r",
      screen: { probe: "probe:after" },
    });
    expect(read(sample("later", 4, { Wait: {} }))).toMatchObject({ settled: true, pressed: null });
  });

  test("waits for every character of typed text", () => {
    const read = settledScreens(readScreen);
    read(sample("before", 0));
    expect(read(sample("part", 2, typed("abc")))).toMatchObject({ settled: false });
    expect(read(sample("all", 3))).toMatchObject({ settled: true, pressed: "abc" });
  });

  test("waits for Pi to draw at the current size", () => {
    const read = settledScreens(readScreen);
    read(sample("before", 0));
    expect(read(sample("old size", 0, null, "140x50"))).toMatchObject({
      settled: false,
      screen: { probe: "probe:before" },
    });
  });

  test("does not wait for a count of the keys Pi scrolls with", () => {
    const read = settledScreens(readScreen);
    read(sample("before", 5));
    expect(read(sample("scrolled", 5, typed(PAGE_DOWN)))).toMatchObject({
      settled: true,
      pressed: PAGE_DOWN,
    });
  });

  test("counts a key once when several extractors read the same sample", () => {
    const read = settledScreens(readScreen);
    read(sample("before", 0));
    const pressed = sample("after", 1, typed("j"));
    expect(read(pressed)).toBe(read(pressed));
    expect(read(pressed)).toMatchObject({ settled: true, pressed: "j" });
  });
});
