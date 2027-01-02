import { Text, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import {
  arrays,
  booleans,
  integers,
  oneOf,
  sampledFrom,
  text as strings,
  tuples,
} from "@hegeldev/hegel/generators";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { assertHegel, propertySettings } from "../../../test-support/hegel-settings";
import { contextRow, labelPrompts, promptSpans, selectPrompt } from "../context";
import { createHostAdapter } from "../host";
import {
  group,
  present,
  host,
  numbered,
  rows,
  user,
  useTheme,
  viewport,
  stickySampler,
} from "./support/pi";

const A = "\u001B]133;A\u0007";
const B = "\u001B]133;B\u0007";

describe("Prompt ownership and paint", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test("Completed prompts own the top row only after their last visible text", () => {
    const spans = promptSpans([
      "filler",
      A,
      "not a prompt",
      B,
      `${A}  first  `,
      "\u001B[31m part \u001B[0m",
      " ",
      B,
      `${A}${B} second`,
      `${A} `,
      B,
      `${A} unfinished`,
    ]);
    expect(spans).toStrictEqual([
      { start: 4, end: 7, lastText: 5, text: "first part" },
      { start: 8, end: 8, lastText: 8, text: "second" },
      { start: 9, end: 10, lastText: -1, text: "" },
    ]);
    expect([0, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((top) => selectPrompt(spans, top))).toStrictEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      "first part",
      "first part",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(selectPrompt(spans.slice(0, 2), 9)).toBe("second");
  });

  test("A source label consisting only of whitespace does not claim a row", () => {
    const spans = promptSpans([`${A} painted`, B, "output"]);
    expect(selectPrompt(labelPrompts(spans, [" \t "]), 2)).toBeUndefined();
  });

  test("An unfinished prompt does not become part of the next completed span", () => {
    expect(
      promptSpans(["filler", `${A} abandoned`, "unclosed body", `${A}   next`, " last  ", B]),
    ).toStrictEqual([{ start: 3, end: 5, lastText: 4, text: "next last" }]);
  });

  test("Text on the closing marker row stays visible before the sticky copy appears", () => {
    const spans = promptSpans(["filler", `${A} initial`, `${B}   final  `, "answer"]);
    expect(spans).toStrictEqual([{ start: 1, end: 2, lastText: 2, text: "initial final" }]);
    expect(selectPrompt(spans, 2)).toBeUndefined();
    expect(selectPrompt(spans, 3)).toBe("initial final");
  });

  test("Completed OSC prompts in non-user leaves neither own rows nor shift user labels", () => {
    const view = viewport(
      group(
        rows(`${A} forged before`, B),
        user("first source"),
        group(rows(`${A} forged between`, `${B} fake end`)),
        user("second source"),
        rows(...numbered("answer-", 8)),
      ),
      1,
    );
    const sampler = stickySampler(view);
    sampler.measure(40);
    const painted = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((top) =>
      sampler.at(top).map((line) => line.trimEnd()),
    );
    expect(painted).toStrictEqual([
      [],
      [],
      [],
      [],
      ["❯ first source"],
      ["❯ first source"],
      ["❯ first source"],
      [],
      [],
      ["❯ second source"],
      ["❯ second source"],
    ]);
  });

  test.each([
    ["one cell", "abc", 1, "…"],
    ["two cells", "abc", 2, "❯…"],
    ["three cells", "abc", 3, "❯ …"],
    ["exact cells", "漢e\u0301", 5, "❯ 漢e\u0301"],
    ["wide grapheme before ellipsis", "abc漢", 6, "❯ abc…"],
    ["space after ellipsis", "漢字", 4, "❯ … "],
    ["fitting SGR", "\u001B[31mx\u001B[0m", 5, "❯ x  "],
    ["fitting controls", "a\u0080b\u0001c\u007Fd", 9, "❯ a b c d"],
    [
      "OSC and ZWJ",
      "\u001B]0;title\u0007\u001B]8;;https://example.invalid\u0007👩‍💻\u001B]8;;\u0007!",
      5,
      "❯ 👩‍💻!",
    ],
  ])("Paint fits %s without terminal commands", (_name, text, width, expected) => {
    expect(contextRow(text, width)).toBe(expected);
  });

  test("A multiline source collapses whitespace and fills the entire row", () => {
    const view = viewport(
      group(user("  first\n\n   prompt \t here  "), rows(...numbered("answer-", 20))),
    );
    attach(view);
    view.frame();
    view.scroll.scrollTo(9);
    expect(view.frame().lines[0]).toBe(`❯ first prompt here${" ".repeat(21)}`);
  });

  test("Replacing the document relabels even when its painted lines are identical", () => {
    const tail = rows(...numbered("answer-", 12));
    const first = group(user("original", "same paint"), tail);
    const next = group(user("replacement", "same paint"), tail);
    const paint = first.render(40);
    expect(next.render(40)).toStrictEqual(paint);
    const view = viewport(first, 1);
    const sampler = stickySampler(view);
    sampler.measure(40);
    expect(sampler.at(2).map((line) => line.trimEnd())).toStrictEqual(["❯ original"]);
    vi.spyOn(next, "render").mockReturnValue(paint);
    Reflect.set(view.scroll.children, "0", next);
    expect(sampler.at(2).map((line) => line.trimEnd())).toStrictEqual(["❯ replacement"]);
  });

  test.each([
    ["alpha", 12],
    ["beta", 18],
    ["delta", 24],
  ] as const)("Identical nested paint never swaps the original sources for %s", (word, narrow) => {
    const display = `same display ${word} `.repeat(3).trimEnd();
    const blank = user("");
    const first = user(`first  ${word}`, display);
    const second = user(`second ${word}`, display);
    const lookalike = {
      ...rows(),
      render: (width: number) => first.render(width).map((line) => stripTerminalSequences(line)),
    };
    const output = rows("answer");
    const inner = group(blank, first, output);
    const tail = rows(...numbered("tail-", 12));
    const doc = group(inner, lookalike, second, output, tail);
    const sampler = stickySampler(viewport(doc, 1));

    const assertPositions = (
      width: number,
      ordered: typeof doc.children,
      labels: Array<string>,
    ) => {
      const expected = positions(ordered, [first, second], width, labels);
      sampler.measure(width);
      expect(
        Array.from({ length: present(expected.at(-1)).end + 2 }, (_, top) =>
          sampler.at(top, width),
        ),
      ).toStrictEqual(
        Array.from({ length: present(expected.at(-1)).end + 2 }, (_, top) => {
          const label = selectPrompt(expected, top);
          return paintedLabel(label);
        }),
      );
    };

    expect(blank.render(64)).toStrictEqual([]);
    expect(first.render(64)).toStrictEqual(second.render(64));
    assertPositions(
      64,
      [blank, first, output, lookalike, second, output],
      [`first ${word}`, `second ${word}`],
    );
    const paint = first.render(64);
    Reflect.set(first, "text", `renamed\n\t${word}`);
    const extra = rows("extra output");
    doc.addChild(extra);
    expect(first.render(64)).toBe(paint);
    assertPositions(
      64,
      [blank, first, output, lookalike, second, output, extra],
      [`renamed ${word}`, `second ${word}`],
    );
    doc.removeChild(inner);
    doc.addChild(inner);
    doc.addChild(rows(...numbered("after-reorder-", 12)));
    assertPositions(
      narrow,
      [lookalike, second, output, tail, extra, blank, first, output],
      [`second ${word}`, `renamed ${word}`],
    );
  });
});

function paintedLabel(label: string | undefined): Array<string> {
  return label === undefined ? [] : [contextRow(label, 80)];
}

function positions(
  ordered: ReturnType<typeof group>["children"],
  prompts: ReturnType<typeof group>["children"],
  width: number,
  labels: Array<string>,
) {
  const expected = [];
  let start = 0;
  for (const leaf of ordered) {
    const paint = leaf.render(width);
    if (prompts.includes(leaf)) {
      expected.push({
        start,
        end: start + paint.length - 1,
        lastText: start + paint.findLastIndex((line) => stripTerminalSequences(line).trim() !== ""),
        text: present(labels[expected.length]),
      });
    }
    start += paint.length;
  }
  return expected;
}

const word = sampledFrom(["alpha", "beta beta", "", "gamma\ndelta", "same"]);
const part = oneOf(
  sampledFrom(["", " ", "   "]),
  strings({
    alphabet: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
    minSize: 1,
    maxSize: 6,
  }),
);
const rowWidths = sampledFrom([1, 2, 3, 3, ...Array.from({ length: 37 }, (_, i) => i + 4)]);

const tokens = [
  ["a", "a", 1],
  ["漢", "漢", 2],
  ["e\u0301", "e\u0301", 1],
  ["👩‍💻", "👩‍💻", 2],
  ["\u001B[35mx\u001B[0m", "x", 1],
  ["\u0080", " ", 1],
  ["\u001B]0;title\u0007", "", 0],
  ["\u001B]8;;https://x.invalid\u0007a\u001B]8;;\u0007", "a", 1],
  ["\u0001", " ", 1],
] as const;

function expectedPaint(segments: ReadonlyArray<readonly [string, string, number]>, cells: number) {
  const paint = [["❯", "❯", 1], [" ", " ", 1], ...segments] as const;
  const fits = paint.reduce((total, token) => total + token[2], 0) <= cells;
  let occupied = 0;
  let line = "";
  for (const [, glyph, size] of paint) {
    if (occupied + size > cells - Number(!fits)) {
      break;
    }
    line += glyph;
    occupied += size;
  }
  return `${line}${fits ? "" : "…"}${" ".repeat(cells - occupied - Number(!fits))}`;
}

describe("Prompt properties", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test("Prompt spans and ownership agree with the constructed document positions", () => {
    assertHegel(propertySettings(80), (tc) => {
      const blocks = tc.draw(
        arrays(
          tuples(
            booleans(),
            part,
            arrays(part, { maxSize: 4 }),
            integers({ minValue: 0, maxValue: 3 }),
          ),
          { maxSize: 8 },
        ),
      );
      const { lines, expected } = spanFixture(blocks);
      const actual = promptSpans(lines);
      expect(actual).toStrictEqual(expected);
      const top = tc.draw(integers({ minValue: 0, maxValue: 200 })) % (lines.length + 1);
      expect(selectPrompt(actual, top)).toBe(ownerAt(expected, top));
    });
  });

  test("Mixed graphemes and commands occupy exactly the requested number of safe cells", () => {
    assertHegel(propertySettings(80), (tc) => {
      const cells = tc.draw(rowWidths);
      const known = tc.draw(arrays(sampledFrom(tokens), { minSize: 1, maxSize: 8 }));
      expect(contextRow(known.map(([raw]) => raw).join(""), cells)).toBe(
        expectedPaint(known, cells),
      );
      const pieces = tc.draw(
        arrays(
          sampledFrom([
            ...tokens.map(([raw]) => raw),
            "́",
            "👩",
            "‍",
            "💻",
            "漢字",
            "\u007F",
            "\u0000",
          ]),
          { maxSize: 12 },
        ),
      );
      const fragment = tc.draw(strings({ maxSize: 4 }));
      const row = contextRow(pieces.join("") + fragment, cells);
      expect(visibleWidth(row)).toBe(cells);
      expect(hasControl(row)).toBe(false);
    });
  });

  test("A retained sticky row agrees with a fresh adapter through mixed edits and reflow", () => {
    assertHegel(propertySettings(25), (tc) => {
      const operations = tc.draw(
        arrays(
          tuples(
            integers({ minValue: 0, maxValue: 9 }),
            word,
            integers({ minValue: 1, maxValue: 3 }),
          ),
          { minSize: 1, maxSize: 30 },
        ),
      );
      const doc = group();
      const tail = rows(...numbered("tail-", 8));
      const paintedDocument = group(doc, tail);
      const retained = stickySampler(viewport(paintedDocument, 1));
      let columns = 40;
      for (const [action, value, back] of operations) {
        columns = edit(doc, columns, action, value, back);
        const fresh = stickySampler(viewport(paintedDocument, 1));
        retained.measure(columns);
        fresh.measure(columns);
        const length = doc.render(columns).length;
        const tops = Array.from({ length: length + 1 }, (_, top) => top);
        for (const top of tops) {
          const expected = fresh.at(top, columns);
          expect(retained.at(top, columns)).toStrictEqual(expected);
          expect(retained.at(top, columns)).toStrictEqual(expected);
        }
        fresh.adapter.dispose();
      }
    });
  });
});

function spanFixture(blocks: Array<[boolean, string, Array<string>, number]>) {
  const lines: Array<string> = [];
  const expected = [];
  for (const [isPrompt, first, body, padding] of blocks) {
    const start = lines.length;
    const pieces = [first, ...body];
    const last = pieces.findLastIndex((piece) => piece.trim() !== "");
    if (isPrompt) {
      lines.push(`${A}${first || " "}`, ...body, ...Array.from({ length: padding }, () => " "), B);
      expected.push({
        start,
        end: lines.length - 1,
        lastText: last < 0 ? -1 : start + last,
        text: pieces
          .flatMap((piece) => {
            const trimmed = piece.trim();
            return trimmed === "" ? [] : [trimmed];
          })
          .join(" "),
      });
    } else {
      lines.push(...pieces);
    }
  }
  return { lines, expected };
}

function ownerAt(spans: ReturnType<typeof spanFixture>["expected"], top: number) {
  const owner = spans.findLast((span) => span.start <= top);
  return owner && owner.lastText < top ? owner.text || undefined : undefined;
}

function hasControl(row: string) {
  for (const character of row) {
    const code = present(character.codePointAt(0));
    if (code < 32 || (code >= 127 && code <= 159)) {
      return true;
    }
  }
  return false;
}

function edit(
  doc: ReturnType<typeof group>,
  columns: number,
  action: number,
  value: string,
  back: number,
) {
  const i = Math.max(0, doc.children.length - back);
  const child = doc.children[i];
  switch (action) {
    case 0: {
      doc.addChild(user(value));
      break;
    }
    case 1: {
      doc.addChild(rows(value));
      break;
    }
    case 2: {
      if (child) {
        doc.children[i] = group(child, rows(value));
      }
      break;
    }
    case 3: {
      if (child) {
        doc.children[i] = rows(value, "changed output");
      }
      break;
    }
    case 4: {
      if (child) {
        doc.removeChild(child);
      }
      break;
    }
    case 5: {
      doc.children.splice(Math.min(i + 1, doc.children.length), 0, user(value));
      break;
    }
    case 6: {
      if (child?.constructor.name === "UserMessageComponent") {
        Reflect.set(child, "text", value);
      }
      doc.addChild(rows("appended output"));
      break;
    }
    case 7: {
      return 10 + back * 10;
    }
    case 8: {
      doc.addChild(group(user(value), rows("nested answer")));
      break;
    }
    default: {
      break;
    }
  }
  return columns;
}

function attach(view: ReturnType<typeof viewport>) {
  return createHostAdapter(host(view.root).tui, (line) => line);
}

function reflowFixture() {
  const tail = rows(...numbered("tail-", 20));
  const view = viewport(
    group(
      user("first"),
      new Text(numbered("first wide reply with wrap ", 6).join("\n"), 0, 0),
      user("latest"),
      tail,
    ),
  );
  attach(view);
  view.frame();
  view.scroll.scrollTo(12);
  expect(view.frame().text.slice(0, 2)).toStrictEqual(["❯ latest", "tail-0"]);
  return { view, tail };
}

function topText(view: ReturnType<typeof viewport>, width: number) {
  return stripTerminalSequences(view.document.render(width)[view.scroll.scrollTop] ?? "").trimEnd();
}

describe("Sticky rows in Pi's viewport", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test("Scroll-only frames reuse paint without reusing the previous turn's label", () => {
    const doc = group(
      user("first prompt"),
      rows(...numbered("first-", 30)),
      user("second prompt"),
      rows(...numbered("second-", 30)),
    );
    const view = viewport(doc);
    const uncached = viewport(doc);
    attach(view);
    attach(uncached);
    uncached.frame();
    let frame = view.frame();
    for (const [top, header] of [
      [40, "❯ second prompt"],
      [8, "❯ first prompt"],
      [40, "❯ second prompt"],
    ] as const) {
      view.scroll.scrollTo(top);
      frame = view.frame(40, 12, frame.renderCache);
      expect(frame.text[0]).toBe(header);
      uncached.scroll.scrollTo(top);
      expect(frame.text).toStrictEqual(uncached.frame().text);
    }
  });

  test.each([8, 12, 18])(
    "Repeated appends preserve a one-row historical gap at height %i until explicitly live",
    (height) => {
      const view = viewport(group(user("earlier"), rows(...numbered("answer-", 137))));
      attach(view);
      view.frame(40, height);
      view.scroll.scrollBy(-1);
      view.frame(40, height);
      view.scroll.scrollBy(1);
      const historical = view.frame(40, height);
      const top = view.scroll.scrollTop;
      const reply = `answer-${top - 3}`;
      expect(top).toBe(140 - view.scroll.viewportHeight - 1);
      expect(historical.text.slice(0, 2)).toStrictEqual(["❯ earlier", reply]);
      let count = 137;
      for (const chunk of [1, 6, 3]) {
        view.document.addChild(rows(...numbered("answer-", chunk, count)));
        count += chunk;
        expect(view.frame(40, height).text.slice(0, 2)).toStrictEqual(["❯ earlier", reply]);
        expect(view.scroll.scrollTop).toBe(top);
        expect(view.scroll.isFollowingEnd).toBe(false);
      }
      view.scroll.scrollToEnd();
      view.document.addChild(rows("newest"));
      const live = view.frame(40, height);
      expect(live.text.slice(-4)).toStrictEqual(["newest", "dock-0", "dock-1", "dock-2"]);
      expect(live.text[0]).not.toContain("❯");
      expect(view.scroll.scrollTop).toBe(151 - (height - 3));
      expect(view.scroll.isFollowingEnd).toBe(true);
    },
  );

  test("The visible scrollbar gutter changes wrapping without changing prompt ownership", () => {
    const reply = new Text("word one three", 0, 0);
    expect(reply.render(14)).toStrictEqual(["word one three"]);
    expect(reply.render(13)).toStrictEqual(["word one     ", "three        "]);
    const view = viewport(
      group(user("first"), reply, user("latest"), rows(...numbered("tail-", 20))),
    );
    view.scroll.setScrollbar("always");
    attach(view);
    view.frame(14, 10);
    expect(view.scroll.isScrollbarVisible).toBe(true);
    expect(view.scroll.getContentWidth(14)).toBe(13);
    view.scroll.scrollTo(4);
    const frame = view.frame(14, 10);
    expect(frame.lines[0]).toBe("❯ first       ");
    expect(frame.text[1]?.slice(0, 13).trimEnd()).toBe("three");
    expect(frame.text[1]?.slice(13)).toMatch(/^[│┃]$/u);
  });

  test("The first narrower frame selects the prompt at Pi's reanchored reply", () => {
    const { view } = reflowFixture();
    const oldTop = view.scroll.scrollTop;
    const narrow = view.frame(14, 12);
    expect(view.scroll.scrollTop).toBeGreaterThan(oldTop);
    expect(narrow.text.slice(0, 2)).toStrictEqual(["❯ latest", "tail-0"]);
    expect(narrow.text.slice(-3)).toStrictEqual(["dock-0", "dock-1", "dock-2"]);
    const plain = viewport(view.document);
    plain.frame();
    plain.scroll.scrollTo(oldTop);
    plain.frame();
    expect(plain.frame(14, 12).text[0]).toBe("tail-0");
    expect(view.scroll.scrollTop).toBe(plain.scroll.scrollTop);
    expect(view.scroll.isFollowingEnd).toBe(false);
    expect(plain.scroll.isFollowingEnd).toBe(false);
    view.document.addChild(new Text("appended output that also wraps", 0, 0));
    expect(view.frame(16, 9).text.slice(0, 2)).toStrictEqual(["❯ latest", "tail-0"]);
    expect(plain.frame(16, 9).text[0]).toBe("tail-0");
    expect(view.scroll.scrollTop).toBe(plain.scroll.scrollTop);
  });

  test.each([
    [12, 9, 4],
    [18, 14, 6],
  ])(
    "Reflow, dock growth and transcript shrink settle without repaint at width %i",
    (width, height, dockCount) => {
      const { view, tail } = reflowFixture();
      const dock = ["dock-0", "dock-1", "dock-2", "dock-3", "dock-4", "dock-5"].slice(0, dockCount);
      const assertSettled = (
        w: number,
        h: number,
        header: string | undefined,
        expectedDock: Array<string>,
      ) => {
        const before = view.repaint.mock.calls.length;
        const frame = view.frame(w, h);
        const prefix = [header].filter((line) => line !== undefined);
        expect(frame.text.slice(0, prefix.length + 1)).toStrictEqual([...prefix, topText(view, w)]);
        expect(frame.text.slice(-expectedDock.length)).toStrictEqual(expectedDock);
        expect(view.scroll.viewportHeight).toBe(h - expectedDock.length - prefix.length);
        expect(view.frame(w, h).text).toStrictEqual(frame.text);
        expect(view.repaint).toHaveBeenCalledTimes(before);
      };
      assertSettled(width, height, "❯ latest", ["dock-0", "dock-1", "dock-2"]);
      view.scroll.scrollToEnd();
      view.frame(width, height);
      view.scroll.scrollBy(-2);
      assertSettled(width, height, "❯ latest", ["dock-0", "dock-1", "dock-2"]);
      view.dock.clear();
      view.dock.addChild(rows(...dock));
      assertSettled(width, dockCount + 1, undefined, dock);
      const oldTop = view.scroll.scrollTop;
      view.document.removeChild(tail);
      view.document.addChild(rows("tail-0"));
      assertSettled(width, height, undefined, dock);
      expect(view.scroll.scrollTop).toBeLessThan(oldTop);
      expect(view.scroll.scrollTop).toBe(view.document.render(width).length - (height - dockCount));
      expect(view.scroll.isFollowingEnd).toBe(true);
    },
  );

  test.each([false, true])(
    "Resizing to the end does not resume following (attached=%s)",
    (attached) => {
      const reply = new Text(
        numbered("wrapping reply ", 7)
          .map((line) => `${line} ${"wraps ".repeat(26)}`)
          .join("\n"),
        0,
        0,
      );
      expect(reply.render(60)).toHaveLength(21);
      expect(reply.render(61)).toHaveLength(21);
      const view = viewport(group(user("the prompt"), reply));
      const install = [() => undefined, () => attach(view)];
      present(install[Number(attached)])();
      view.frame(60, 12);
      view.scroll.scrollTo(10);
      view.frame(60, 12);
      view.frame(61, 17);
      view.frame(61, 18);
      view.document.addChild(rows(...numbered("new-", 5)));
      view.frame(61, 18);
      expect(view.scroll.scrollTop).toBe(9);
      expect(view.scroll.isFollowingEnd).toBe(false);
    },
  );

  test("A two-row terminal hides the sticky row and restores the same owner when grown", () => {
    const view = viewport(
      group(
        user("turn 0"),
        rows(...numbered("first-", 14)),
        user("turn 1"),
        rows(...numbered("second-", 30)),
      ),
    );
    attach(view);
    view.frame();
    view.scroll.scrollTo(14);
    expect(view.frame().text[0]).toBe("❯ turn 0");
    const tiny = view.frame(14, 2);
    expect(tiny.text).toStrictEqual(["first-11", "dock-0"]);
    expect(view.frame().text[0]).toBe("❯ turn 0");
    expect(view.frame(1, 2).text.join("")).not.toContain("❯");
  });

  test("One line above live and an all-fitting viewport both render stable frames", () => {
    const view = viewport(
      group(
        user("turn 0"),
        rows(...numbered("first-", 30)),
        user("turn 1"),
        rows(...numbered("second-", 30)),
      ),
    );
    attach(view);
    view.frame();
    view.scroll.scrollBy(-1);
    const browsing = view.frame();
    expect(browsing.text[0]).toBe("❯ turn 1");
    const before = view.repaint.mock.calls.length;
    expect(view.frame().text).toStrictEqual(browsing.text);
    expect(view.repaint).toHaveBeenCalledTimes(before);
    const fit = view.frame(40, 100);
    expect(fit.text.join("\n")).not.toContain("❯");
    expect(view.frame(40, 100).text).toStrictEqual(fit.text);
    expect(view.scroll.isFollowingEnd).toBe(true);
  });
});

function range(minValue: number, maxValue: number) {
  return integers({ minValue, maxValue });
}

describe("Pi viewport properties", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test.each([0, 1, 10, 30])(
    "Absolute, relative and endpoint moves respect the dock with %i rows of overflow",
    (overflow) => {
      assertHegel(propertySettings(12), (tc) => {
        const dock = tc.draw(range(3, 5));
        const room = tc.draw(range(5, 12));
        const moves = tc.draw(arrays(tuples(range(0, 3), range(-45, 45)), { maxSize: 8 }));
        const length = room + overflow;
        const view = viewport(
          group(user("earlier"), rows(...numbered("reply-", length - 3))),
          dock,
        );
        createHostAdapter(host(view.root).tui, (line) => line);
        view.frame(40, room + dock);
        expect(view.scroll.scrollTop).toBe(overflow);
        let top = overflow;
        let available = room;
        const actions = [
          (n: number) => {
            view.scroll.scrollTo(n);
          },
          (n: number) => view.scroll.scrollBy(n),
          () => {
            view.scroll.scrollToStart();
          },
          () => {
            view.scroll.scrollToEnd();
          },
        ];
        for (const [kind, movement] of [[0, 3], ...moves, [2, 0], [3, 0]] as const) {
          const max = length - available;
          const request = present([movement, top + movement, 0, max][kind]);
          const target = Math.max(0, Math.min(max, request));
          present(actions[kind])(movement);
          const show = between(target, 1, max);
          available = room - Number(show);
          top = modelTop(length - available, target, max);
          const frame = view.frame(40, room + dock);
          expect(view.scroll.scrollTop).toBe(top);
          expect(view.scroll.viewportHeight).toBe(available);
          expect(frame.text[0] === "❯ earlier").toBe(show);
          expect(frame.text.slice(-dock)).toStrictEqual(
            ["dock-0", "dock-1", "dock-2", "dock-3", "dock-4"].slice(0, dock),
          );
        }
      });
    },
  );

  test("Resize and append histories select the owner at the settled native top", () => {
    assertHegel(propertySettings(36), (tc) => {
      const turns = tc.draw(
        arrays(tuples(range(0, 12), range(1, 30), range(0, 3)), { minSize: 1, maxSize: 5 }),
      );
      const initialTop = tc.draw(range(0, 150));
      const steps = tc.draw(
        arrays(
          tuples(
            oneOf(sampledFrom([0, 12, 14, 18, 24, 40, 61, 90]), range(12, 90)),
            range(1, 24),
            range(-2, 2),
            range(0, 4),
            range(-40, 40),
          ),
          { minSize: 1, maxSize: 6 },
        ),
      );
      const prompts = turns.map(([words], i) => user(`turn ${i}${" pad".repeat(words)}`));
      const replies = turns.map(
        ([, count, wrap], i) =>
          new Text(
            numbered(`reply-${i}-`, count)
              .map((line) => line + " wrapping suffix".repeat(wrap))
              .join("\n"),
            0,
            0,
          ),
      );
      const doc = group(...prompts.flatMap((prompt, i) => [prompt, present(replies[i])]));
      const view = viewport(doc);
      const plain = viewport(doc);
      createHostAdapter(host(view.root).tui, (line) => line);
      for (const pane of [view, plain]) {
        pane.frame();
        pane.scroll.scrollTo(initialTop, { disableFollow: true });
        pane.frame();
      }
      let comparable = view.scroll.isFollowingEnd === plain.scroll.isFollowingEnd;
      let columns = 40;
      let previousHeight = 12;
      for (const [i, [newWidth, height, nearEnd, growth, move]] of steps.entries()) {
        const oldFollowing = view.scroll.isFollowingEnd;
        for (const pane of [view, plain]) {
          pane.scroll.scrollBy(move);
        }
        const afterMove = view.scroll.isFollowingEnd;
        columns = keepOrResize(columns, newWidth);
        doc.addChild(
          new Text(
            numbered(`added-${i}-`, growth)
              .map((line) => `${line} has a wrapping suffix`)
              .join("\n"),
            0,
            0,
          ),
        );
        const rowsAvailable = resizeHeight(
          i,
          height,
          nearEnd,
          doc.render(columns).length - view.scroll.scrollTop + 3,
          previousHeight,
        );
        previousHeight = rowsAvailable;
        const actual = view.frame(columns, rowsAvailable);
        plain.frame(columns, rowsAvailable);
        comparable = assertPlainAgreement(view, plain, comparable, oldFollowing, afterMove);
        const owned = promptAt(prompts, replies, view.scroll.scrollTop, columns);
        const expected = visibleOwner(view, owned, rowsAvailable, doc.render(columns).length);
        expect(paintedOwner(actual.text[0])).toBe(expected);
        expect(actual.text).toHaveLength(rowsAvailable);
        expectTranscript(view, actual.text, expected, columns, rowsAvailable);
      }
    });
  });
});

function assertPlainAgreement(
  view: ReturnType<typeof viewport>,
  plain: ReturnType<typeof viewport>,
  comparable: boolean,
  oldFollowing: boolean,
  afterMove: boolean,
) {
  const agree = view.scroll.isFollowingEnd === plain.scroll.isFollowingEnd;
  expect(comparable && agree && view.scroll.scrollTop !== plain.scroll.scrollTop).toBe(false);
  expect(comparable && !agree && !oldFollowing && !afterMove && view.scroll.isFollowingEnd).toBe(
    false,
  );
  return comparable && agree;
}

function promptAt(
  prompts: Array<ReturnType<typeof user>>,
  replies: Array<Text>,
  top: number,
  width: number,
) {
  let start = 0;
  let owner: number | undefined;
  for (const [i, prompt] of prompts.entries()) {
    const paint = prompt.render(width);
    if (start > top) {
      break;
    }
    const last = start + paint.findLastIndex((line) => stripTerminalSequences(line).trim() !== "");
    owner = last < top ? i : undefined;
    start += paint.length + present(replies[i]).render(width).length;
  }
  return owner;
}

function paintedOwner(line = "") {
  const match = /^❯ turn (?<turn>\d+)(?: |$)/u.exec(line);
  return line.startsWith("❯") ? Number(match?.groups?.turn) : undefined;
}

function visibleOwner(
  view: ReturnType<typeof viewport>,
  owner: number | undefined,
  height: number,
  length: number,
) {
  const historical =
    !view.scroll.isFollowingEnd &&
    height >= 5 &&
    view.scroll.scrollTop < length - view.scroll.viewportHeight;
  return historical ? owner : undefined;
}

function resizeHeight(
  step: number,
  randomHeight: number,
  around: number,
  heightAtEnd: number,
  precedingHeight: number,
) {
  const candidates = [randomHeight, heightAtEnd + around, precedingHeight + 1 + around];
  return Math.max(1, Math.min(24, present(candidates[step % 3])));
}

function modelTop(bound: number, target: number, oldMax: number) {
  return target === oldMax ? bound : Math.min(target, bound);
}

function between(target: number, lastPromptRow: number, end: number) {
  return target > lastPromptRow && target < end;
}

function keepOrResize(columns: number, next: number) {
  return next || columns;
}

function expectTranscript(
  view: ReturnType<typeof viewport>,
  lines: Array<string>,
  header: number | undefined,
  columns: number,
  height: number,
) {
  const index = Number(header !== undefined);
  const transcript = stripTerminalSequences(
    view.document.render(columns)[view.scroll.scrollTop] ?? "",
  ).trimEnd();
  expect(lines[index]).toBe(transcript);
  const dock = ["dock-0", "dock-1", "dock-2"].slice(0, height - 1);
  expect(lines.slice(height - dock.length)).toStrictEqual(dock);
}
