import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { group, numbered, rows, stickySampler, user, useTheme, viewport } from "./support/pi";

const A = "\u001B]133;A\u0007";
const B = "\u001B]133;B\u0007";

function header(sampler: ReturnType<typeof stickySampler>, top: number, width = 40) {
  return sampler.at(top, width).map((line) => line.trimEnd());
}

function transcript() {
  const message = user("Earlier");
  const archive = rows("archived preamble");
  const tail = rows(...numbered("answer-", 16));
  const document = group(archive, message, tail);
  const view = viewport(document, 1);
  const sampler = stickySampler(view);
  sampler.measure(40);
  expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
  return { message, archive, tail, document, sampler, view };
}

describe("Sticky rows reuse the unchanged transcript prefix", () => {
  beforeEach(useTheme);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  test("Scroll-only frames do not render a second copy of each user block", () => {
    const { message, sampler } = transcript();
    const render = vi.spyOn(message, "render");
    expect(header(sampler, 8)).toStrictEqual(["❯ Earlier"]);
    expect(render).toHaveBeenCalledExactlyOnceWith(40);
  });

  test("Appending, truncating and editing right after a prompt do not rescan the archived prompt", () => {
    const { message, document, tail, sampler } = transcript();
    const scrub = vi.spyOn(String.prototype, "includes");
    const startPaint = message.render(40)[0];
    const newTail = rows(...numbered("edited-", 16));
    const extra = rows("new output");
    document.addChild(extra);
    sampler.measure(40);
    expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
    expect(scrub.mock.contexts).toContain("new output");
    expect(scrub.mock.contexts).not.toContain("archived preamble");
    expect(scrub.mock.contexts).not.toContain(startPaint);
    scrub.mockClear();
    document.removeChild(extra);
    sampler.measure(40);
    expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
    expect(scrub.mock.contexts).not.toContain("archived preamble");
    expect(scrub.mock.contexts).not.toContain(startPaint);
    scrub.mockClear();
    document.removeChild(tail);
    document.addChild(newTail);
    sampler.measure(40);
    expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
    expect(scrub.mock.contexts).toContain("edited-0");
    expect(scrub.mock.contexts).not.toContain("archived preamble");
    expect(scrub.mock.contexts).not.toContain(startPaint);
  });

  test("Changing only a wrapped user's own paint invalidates its old matching block", () => {
    const { message, document, sampler } = transcript();
    const paint = document.render(40);
    vi.spyOn(document, "render").mockReturnValue([...paint, "new output"]);
    message.setOutputPad(2);
    const source = vi.fn<() => string>(() => "Earlier");
    Object.defineProperty(message, "text", { get: source });
    sampler.measure(40);
    expect(header(sampler, 7)).toStrictEqual([]);
    expect(source).not.toHaveBeenCalled();
  });

  test("An equal copy of a wrapped user's paint still reuses its archived block", () => {
    const { message, document, sampler } = transcript();
    const paint = document.render(40);
    const block = message.render(40);
    vi.spyOn(message, "render").mockImplementation(() => [...block]);
    vi.spyOn(document, "render").mockReturnValue([...paint, "new output"]);
    const scrub = vi.spyOn(String.prototype, "includes");
    sampler.measure(40);
    expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
    expect(scrub.mock.contexts).not.toContain(block[0]);
  });

  test("A width change rebuilds the index even when a document wrapper reuses its output array", () => {
    const { document, sampler } = transcript();
    const paint = document.render(40);
    vi.spyOn(document, "render").mockReturnValue(paint);
    const scrub = vi.spyOn(String.prototype, "includes");
    sampler.measure(30);
    expect(header(sampler, 7, 30)).toStrictEqual([]);
    expect(scrub.mock.contexts).toContain("archived preamble");
  });

  test("A new document never inherits the previous document's archived records", () => {
    const { archive, message, tail, document, sampler, view } = transcript();
    const replacement = group(archive, message, tail);
    vi.spyOn(replacement, "render").mockReturnValue(document.render(40));
    const scrub = vi.spyOn(String.prototype, "includes");
    Reflect.set(view.scroll.children, "0", replacement);
    expect(header(sampler, 7)).toStrictEqual(["❯ Earlier"]);
    expect(scrub.mock.contexts).toContain("archived preamble");
  });

  test("Changing a one-row prompt invalidates a span whose end is exactly on the edit", () => {
    const message = user("One-row source");
    const render = vi.spyOn(message, "render").mockReturnValue([`${A}${B} painted`]);
    const doc = group(message, rows(...numbered("answer-", 20)));
    const sampler = stickySampler(viewport(doc, 1));
    sampler.measure(40);
    expect(header(sampler, 4)).toStrictEqual(["❯ One-row source"]);
    render.mockReturnValue(["replacement with no prompt markers"]);
    sampler.measure(40);
    expect(header(sampler, 4)).toStrictEqual([]);
  });

  test("A wrapped user component without a source does not show a substitute label", () => {
    const message = user("private paint");
    Reflect.deleteProperty(message, "text");
    const sampler = stickySampler(viewport(group(message, rows(...numbered("answer-", 20))), 1));
    sampler.measure(40);
    expect(header(sampler, 5)).toStrictEqual([]);
  });
});
