import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createHostAdapter } from "../host";
import {
  group,
  host,
  LAYOUT_NODE,
  numbered,
  present,
  rows,
  useTheme,
  user,
  viewport,
} from "./support/pi";

function history(dockRows: number) {
  const view = viewport(group(user("Earlier"), rows(...numbered("answer-", 30))), dockRows);
  const paint = vi.fn<(line: string) => string>((line) => line);
  createHostAdapter(host(view.root).tui, paint);
  view.frame();
  view.scroll.scrollTo(5);
  return { ...view, paint };
}

describe("Sticky row layout boundaries", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test.each([
    [1, 3],
    [2, 4],
  ])(
    "A %i-row dock leaves room for one transcript row and a sticky row at height %i",
    (dockRows, height) => {
      const view = history(dockRows);
      const frame = view.frame(40, height);
      expect(frame.text).toStrictEqual(["❯ Earlier", "answer-2", ...numbered("dock-", dockRows)]);
      expect(view.scroll.viewportHeight).toBe(1);
    },
  );

  test("A width change in a two-row terminal leaves the resize to Pi", () => {
    const view = history(1);
    expect(view.frame().text[0]).toBe("❯ Earlier");
    const layout = vi.spyOn(view.scroll, "updateLayout");
    expect(view.frame(42, 2).text).toStrictEqual(["answer-2", "dock-0"]);
    expect(layout).toHaveBeenCalledExactlyOnceWith(
      view.document.render(42).length,
      1,
      view.repaint,
    );
  });

  test("Regrowing after a hidden frame does not reserve a stale sticky row at the bottom", () => {
    const view = history(1);
    expect(view.frame(40, 5).text[0]).toBe("❯ Earlier");
    const bottom = view.document.render(40).length - 4;
    view.scroll.scrollTo(bottom);
    expect(view.frame(40, 5).text.slice(0, 2)).toStrictEqual(["❯ Earlier", "answer-26"]);
    expect(view.frame(40, 2).text).toStrictEqual(["answer-26", "dock-0"]);
    view.scroll.scrollTo(bottom, { disableFollow: true });
    expect(view.scroll.isFollowingEnd).toBe(false);
    expect(view.frame(40, 5).text).toStrictEqual([...numbered("answer-", 4, 26), "dock-0"]);
    expect(view.scroll.scrollTop).toBe(bottom);
  });

  test("Pi reuses the same header component and cached paint while scrolling within a reply", () => {
    const view = history(1);
    const frame = view.frame();
    const entry = present(view.root[LAYOUT_NODE]().entries[0]);
    const header = entry.component;
    expect(frame.text[0]).toBe("❯ Earlier");
    view.paint.mockClear();
    view.scroll.scrollBy(1);
    const next = view.frame(40, 12, frame.renderCache);
    expect(next.text.slice(0, 2)).toStrictEqual(["❯ Earlier", "answer-3"]);
    expect(entry.component).toBe(header);
    expect(view.paint).not.toHaveBeenCalled();
  });
});
