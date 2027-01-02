import assert from "node:assert/strict";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { createChatViewport } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { getLayoutNode } from "../../../node_modules/@earendil-works/pi-tui/dist/layout-node.js";
import { renderLayoutFrame } from "../../../node_modules/@earendil-works/pi-tui/dist/layout.js";
import { createHostAdapter } from "../host";
import {
  group,
  present,
  host,
  layoutSlot,
  LAYOUT_NODE,
  numbered,
  rows,
  setLayout,
  user,
  useTheme,
  viewport,
} from "./support/pi";

const identity = (line: string) => line;
const drift = [
  ["basis", 1],
  ["grow", 2],
  ["shrink", 0],
  ["minSize", 0],
  ["minSize", 2],
  ["maxSize", 5],
  ["visible", () => true],
] as const;

describe("Native layout compatibility", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test("Pi's chat viewport shows one sticky prompt in history and restores its layout on disposal", () => {
    const { root, transcript } = createChatViewport({
      document: group(
        user("Earlier question"),
        rows(...numbered("earlier-", 6)),
        user("Latest question"),
        rows(...numbered("latest-", 8)),
      ),
      pendingMessages: group(rows("pending")),
      status: group(rows("status")),
      widgetsAbove: group(rows("above")),
      editor: group(rows("editor-top", "editor-input", "editor-bottom")),
      widgetsBelow: group(rows("below")),
      footer: group(rows("footer")),
      scrollbar: "hidden",
    });
    const dockRows = [
      "pending",
      "status",
      "above",
      "editor-top",
      "editor-input",
      "editor-bottom",
      "below",
      "footer",
    ];
    const bottomRows = ["latest-4", "latest-5", "latest-6", "latest-7", ...dockRows];
    const frame = () =>
      renderLayoutFrame(root, 40, 12, () => undefined).lines.map((line) =>
        stripTerminalSequences(line).trimEnd(),
      );
    assert(LAYOUT_NODE in root);
    const originalSlot = layoutSlot(root);
    const originalMethod = root[LAYOUT_NODE];
    const native = getLayoutNode(root);
    assert(native?.type === "vstack");

    const adapter = createHostAdapter(host(root).tui, identity);
    const attached = getLayoutNode(root);
    assert(attached?.type === "vstack");
    expect(attached.entries).toHaveLength(3);
    expect(attached.entries[1]).toBe(native.entries[0]);
    expect(attached.entries[2]).toBe(native.entries[1]);
    expect(frame()).toStrictEqual(bottomRows);

    transcript.scrollTo(5);
    expect(frame()).toStrictEqual([
      "❯ Earlier question",
      "earlier-2",
      "earlier-3",
      "earlier-4",
      ...dockRows,
    ]);
    transcript.scrollToEnd();
    expect(frame()).toStrictEqual(bottomRows);

    adapter.dispose();
    expect(layoutSlot(root)).toStrictEqual(originalSlot);
    expect(root[LAYOUT_NODE]).toBe(originalMethod);
  });

  test.each([
    ["no root", undefined],
    ["undefined layout", () => undefined],
    ["not a stack", () => ({ type: "scroll" })],
    ["null entries", () => ({ entries: [null, null] })],
    [
      "throwing layout",
      () => {
        throw new Error("incompatible layout");
      },
    ],
  ])("Discovery leaves %s alone", (_name, produce) => {
    const root = invalidRoot(produce);
    const { tui, repaint } = host(root);
    const adapter = createHostAdapter(tui, identity);
    expect(adapter.render(40)).toStrictEqual([]);
    expect(descriptorValue(root)).toBe(produce);
    expect(repaint).not.toHaveBeenCalled();
    adapter.dispose();
    adapter.dispose();
    expect(repaint).toHaveBeenCalledOnce();
  });

  test("Discovery adds exactly one fixed row before the untouched native pair", () => {
    const { root } = viewport();
    const native = root[LAYOUT_NODE]();
    const produce = () => native;
    setLayout(root, produce);
    const { tui, repaint } = host(root);
    const adapter = createHostAdapter(tui, identity);
    expect(adapter.render(40)).toStrictEqual([]);
    const [header, transcript, dock] = root[LAYOUT_NODE]().entries;
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(header).toMatchObject({ basis: 1, grow: 0, shrink: 0, minSize: 1 });
    expect(transcript).toBe(native.entries[0]);
    expect(dock).toBe(native.entries[1]);
    expect(repaint).toHaveBeenCalledOnce();
  });

  test("Explicit undefined allocation overrides still allow the native pair", () => {
    const { root } = viewport();
    const native = root[LAYOUT_NODE]();
    const entries = native.entries.map((entry) => ({
      ...entry,
      maxSize: undefined,
      visible: undefined,
    }));
    setLayout(root, () => ({ ...native, entries }));
    const { tui, repaint } = host(root);
    createHostAdapter(tui, identity);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(root[LAYOUT_NODE]().entries[1]).toBe(entries[0]);
    expect(root[LAYOUT_NODE]().entries[2]).toBe(entries[1]);
    expect(repaint).toHaveBeenCalledOnce();
  });

  test.each([0, 1].flatMap((entry) => drift.map(([key, value]) => ({ entry, key, value }))))(
    "Allocation drift in native entry $entry ($key=$value) prevents attachment",
    ({ entry, key, value }) => {
      const { root } = viewport();
      const node = root[LAYOUT_NODE]();
      const entries = [...node.entries];
      Reflect.set(present(entries[entry]), key, value);
      const produce = () => ({ ...node, entries });
      setLayout(root, produce);
      const { tui, repaint } = host(root);
      const adapter = createHostAdapter(tui, identity);
      expect(adapter.render(40)).toStrictEqual([]);
      expect(root[LAYOUT_NODE]).toBe(produce);
      expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
      expect(repaint).not.toHaveBeenCalled();
    },
  );

  test.each([
    [
      "locked own method",
      (v: ReturnType<typeof viewport>) =>
        Object.defineProperty(v.root, LAYOUT_NODE, { value: v.root[LAYOUT_NODE] }),
      null,
    ],
    [
      "non-extensible inherited method",
      (v: ReturnType<typeof viewport>) => Object.preventExtensions(v.root),
      { render: 1 },
    ],
    [
      "nonprimary scroll",
      (v: ReturnType<typeof viewport>) => Reflect.set(v.scroll, "primary", false),
      { children: [] },
    ],
    ["positive gap", (v: ReturnType<typeof viewport>) => Reflect.set(v.root, "gap", 2), null],
    [
      "missing width method",
      (v: ReturnType<typeof viewport>) => Reflect.set(v.scroll, "getContentWidth", null),
      { render: 1 },
    ],
  ] as const)("Discovery recovers after a %s and an invalid document", (_name, damage, invalid) => {
    const incompatible = viewport();
    damage(incompatible);
    const before = layoutSlot(incompatible.root);
    const native = incompatible.root[LAYOUT_NODE];
    const { tui, repaint } = host(incompatible.root);
    const adapter = createHostAdapter(tui, identity);
    expect(adapter.render(40)).toStrictEqual([]);
    expect(layoutSlot(incompatible.root)).toStrictEqual(before);
    expect(incompatible.root[LAYOUT_NODE]).toBe(native);
    expect(repaint).not.toHaveBeenCalled();
    const view = viewport();
    tui.layoutRoot = view.root;
    adapter.render(40);
    view.frame(40, 10);
    view.scroll.scrollTo(6);
    expect(view.frame(40, 10).text[0]).toBe("❯ earlier");
    const header = present(view.root[LAYOUT_NODE]().entries[0]);
    Reflect.set(view.scroll.children, "0", invalid);
    expect(header.visible?.({ width: 40, height: 10 })).toBe(false);
    Reflect.set(view.scroll.children, "0", view.document);
    expect(view.frame(40, 10).text[0]).toBe("❯ earlier");
  });

  test.each([
    ["align", "center"],
    ["type", "hstack"],
    ["entries", []],
  ])("A stack with incompatible %s is not decorated", (key, value) => {
    const { root } = viewport();
    const node = { ...root[LAYOUT_NODE](), [key]: value };
    const produce = () => node;
    setLayout(root, produce);
    const { tui, repaint } = host(root);
    createHostAdapter(tui, identity);
    expect(root[LAYOUT_NODE]).toBe(produce);
    expect(repaint).not.toHaveBeenCalled();
  });

  test.each([
    ["scrollTop", "6"],
    ["isFollowingEnd", 0],
    ["scrollTo", null],
    ["updateLayout", null],
    ["children", null],
    ["render", null],
  ])("An invalid transcript %s is not accepted as native", (key, value) => {
    const { root, scroll } = viewport();
    Object.defineProperty(scroll, key, { value });
    const native = root[LAYOUT_NODE];
    const { tui, repaint } = host(root);
    createHostAdapter(tui, identity);
    expect(root[LAYOUT_NODE]).toBe(native);
    expect(layoutSlot(root)).toBeUndefined();
    expect(repaint).not.toHaveBeenCalled();
  });

  test("Replacing only the dock retires the sticky entry without losing any dock rows", () => {
    const view = viewport();
    const { root } = view;
    const initial = root[LAYOUT_NODE]();
    let node = initial;
    setLayout(root, () => node);
    createHostAdapter(host(root).tui, identity);
    view.frame(40, 7);
    view.scroll.scrollTo(6);
    expect(view.frame(40, 7).text).toStrictEqual([
      "❯ earlier",
      "reply-3",
      "reply-4",
      "reply-5",
      "dock-0",
      "dock-1",
      "dock-2",
    ]);
    const prior = present(root[LAYOUT_NODE]().entries[0]);
    const priorPaint = prior.component;
    const replacementDock = group(rows("new-0", "new-1", "new-2", "new-3", "new-4", "new-5"));
    node = {
      ...initial,
      entries: [
        present(initial.entries[0]),
        { ...present(initial.entries[1]), component: replacementDock },
      ],
    };
    expect(view.frame(40, 7).text).toStrictEqual([
      "reply-3",
      "new-0",
      "new-1",
      "new-2",
      "new-3",
      "new-4",
      "new-5",
    ]);
    expect(view.scroll.viewportHeight).toBe(1);
    const updated = root[LAYOUT_NODE]().entries;
    expect(updated[0]).not.toBe(prior);
    expect(updated[1]).toBe(initial.entries[0]);
    expect(updated[2]).toBe(node.entries[1]);
    const retiredDockRender = vi.spyOn(view.dock, "render");
    expect(prior.visible?.({ width: 40, height: 7 })).toBe(false);
    expect(retiredDockRender).not.toHaveBeenCalled();
    expect(priorPaint.render(40)).toStrictEqual([]);
  });

  test.each(["gap", "caps"] as const)(
    "A live delegate passes %s through and never revives a retired row",
    (driftKind) => {
      const first = viewport(group(user("FIRST"), rows(...numbered("first-", 30))));
      const second = viewport(group(user("SECOND"), rows(...numbered("second-", 30))));
      second.frame();
      second.scroll.scrollTo(6);
      const native = first.root[LAYOUT_NODE];
      let next = native.call(first.root);
      const produce = vi.fn<(this: typeof first.root) => typeof next>(function (
        this: typeof first.root,
      ) {
        expect(this).toBe(first.root);
        return next;
      });
      setLayout(first.root, produce);
      const { tui } = host(first.root);
      createHostAdapter(tui, identity);
      first.frame();
      first.scroll.scrollTo(6);
      expect(first.frame().text[0]).toBe("❯ FIRST");
      produce.mockClear();
      const retired = present(first.root[LAYOUT_NODE]().entries[0]);
      const saved = retired.component;
      expect(produce).toHaveBeenCalledOnce();
      const unsupported = {
        gap: { ...next, gap: 2 },
        caps: { ...next, entries: next.entries.map((entry) => ({ ...entry, maxSize: 5 })) },
      }[driftKind];
      next = unsupported;
      expect(first.root[LAYOUT_NODE]()).toBe(unsupported);
      expect(retired.visible?.({ width: 40, height: 12 })).toBe(false);
      expect(saved.render(40)).toStrictEqual([]);
      next = second.root[LAYOUT_NODE]();
      const entries = first.root[LAYOUT_NODE]().entries;
      expect(entries).toHaveLength(3);
      expect(entries[1]).toBe(next.entries[0]);
      expect(entries[2]).toBe(next.entries[1]);
      expect(first.frame().text[0]).toBe("❯ SECOND");
      const secondHeader = present(first.root[LAYOUT_NODE]().entries[0]).component;
      next = native.call(first.root);
      expect(first.frame().text[0]).toBe("❯ FIRST");
      expect(saved.render(40)).toStrictEqual([]);
      expect(secondHeader.render(40)).toStrictEqual([]);
      const active = present(first.root[LAYOUT_NODE]().entries[0]).component;
      produce.mockImplementationOnce(() => {
        throw new Error("delegate failed");
      });
      expect(() => first.root[LAYOUT_NODE]()).toThrow("delegate failed");
      expect(active.render(40)).toStrictEqual([]);
    },
  );
});

function invalidRoot(produce: (() => object | undefined) | undefined) {
  if (produce === undefined) {
    return undefined;
  }
  const root = rows();
  setLayout(root, produce);
  return root;
}

function descriptorValue(root: ReturnType<typeof invalidRoot>): object | undefined {
  const value: unknown = layoutSlot(root ?? {})?.value;
  return typeof value === "function" ? value : undefined;
}

const dimensions = { width: 40, height: 12 };

describe("Layout hook ownership", () => {
  beforeEach(useTheme);
  afterEach(() => vi.unstubAllGlobals());

  test.each(["own", "inherited"] as const)(
    "Disposal restores the exact %s layout slot and is idempotent",
    (kind) => {
      const { root } = viewport();
      const native = root[LAYOUT_NODE];
      const setups = {
        own: () => {
          setLayout(root, native);
        },
        inherited: () => undefined,
      };
      setups[kind]();
      const original = layoutSlot(root);
      const { tui, repaint } = host(root);
      const adapter = createHostAdapter(tui, identity);
      const patched = root[LAYOUT_NODE];
      const enumerable = kind === "own";
      expect(layoutSlot(root)).toStrictEqual({
        value: patched,
        writable: true,
        configurable: true,
        enumerable,
      });
      const copied = {};
      Object.assign(copied, root);
      expect(layoutSlot(copied)).toStrictEqual(
        [undefined, { value: patched, writable: true, configurable: true, enumerable: true }][
          Number(enumerable)
        ],
      );
      expect(root[LAYOUT_NODE]).not.toBe(native);
      expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
      adapter.dispose();
      expect(layoutSlot(root)).toStrictEqual(original);
      expect(root[LAYOUT_NODE]).toBe(native);
      expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
      adapter.dispose();
      expect(repaint).toHaveBeenCalledTimes(2);
    },
  );

  test("A later foreign wrapper survives root switches and never paints or inspects a dead lease", () => {
    const a = viewport(group(user("A"), rows(...numbered("a-", 30))));
    const b = viewport(group(user("B"), rows(...numbered("b-", 30))));
    const { tui } = host(a.root);
    const align = vi.fn<() => "stretch">(() => "stretch");
    const node = {
      ...a.root[LAYOUT_NODE](),
      get align() {
        return align();
      },
    };
    setLayout(a.root, () => node);
    const theme = vi.fn<typeof identity>(identity);
    const adapter = createHostAdapter(tui, theme);
    const saved = a.root[LAYOUT_NODE];
    a.frame();
    b.frame();
    a.scroll.scrollTo(6);
    b.scroll.scrollTo(6);
    setLayout(a.root, function (this: typeof a.root) {
      return saved.call(this);
    });
    const foreign = layoutSlot(a.root);
    expect(a.frame().text.filter((line) => line.startsWith("❯"))).toStrictEqual(["❯ A"]);
    expect(a.root[LAYOUT_NODE]().entries).toHaveLength(3);
    const oldA = present(a.root[LAYOUT_NODE]().entries[0]);
    const paint = oldA.component;
    tui.layoutRoot = b.root;
    adapter.render(40);
    align.mockClear();
    expect(a.root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(align).not.toHaveBeenCalled();
    expect(b.frame().text[0]).toBe("❯ B");
    expect(oldA.visible?.(dimensions)).toBe(false);
    expect(paint.render(40)).toStrictEqual([]);
    tui.layoutRoot = a.root;
    adapter.render(40);
    expect(a.root[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(a.frame().text.filter((line) => line.startsWith("❯"))).toStrictEqual(["❯ A"]);
    const newPaint = present(a.root[LAYOUT_NODE]().entries[0]).component;
    adapter.dispose();
    align.mockClear();
    theme.mockClear();
    expect(layoutSlot(a.root)).toStrictEqual(foreign);
    expect(a.root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(b.root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(newPaint.render(40)).toStrictEqual([]);
    expect(align).not.toHaveBeenCalled();
    expect(theme).not.toHaveBeenCalled();
  });

  test("Detach preserves a later descriptor even when it keeps the very same callable", () => {
    const view = viewport();
    const { root } = view;
    const adapter = createHostAdapter(host(root).tui, identity);
    view.frame();
    view.scroll.scrollTo(6);
    expect(view.frame().text[0]).toBe("❯ earlier");
    const header = present(root[LAYOUT_NODE]().entries[0]);
    const savedPaint = header.component;
    const later = {
      value: root[LAYOUT_NODE],
      writable: false,
      configurable: true,
      enumerable: true,
    };
    Object.defineProperty(root, LAYOUT_NODE, later);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(layoutSlot(root)).toStrictEqual(later);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(header.visible?.(dimensions)).toBe(false);
    expect(savedPaint.render(40)).toStrictEqual([]);
  });

  test("A probe that replaces its inherited slot cannot attach until the new delegate is probed", () => {
    const { root } = viewport();
    const node = root[LAYOUT_NODE]();
    const replacement = {
      value: () => node,
      configurable: true,
      writable: false,
      enumerable: true,
    };
    const inherited = installPredecessor(root, {
      value: () => {
        Object.defineProperty(inherited, LAYOUT_NODE, replacement);
        return node;
      },
      configurable: true,
      writable: true,
      enumerable: false,
    });
    const { tui, repaint } = host(root);
    const adapter = createHostAdapter(tui, identity);
    expect(layoutSlot(inherited)).toStrictEqual(replacement);
    expect(layoutSlot(root)).toBeUndefined();
    expect(root[LAYOUT_NODE]()).toBe(node);
    expect(repaint).not.toHaveBeenCalled();
    expect(adapter.render(40)).toStrictEqual([]);
    expect(layoutSlot(root)).toStrictEqual({
      value: root[LAYOUT_NODE],
      configurable: true,
      writable: true,
      enumerable: false,
    });
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(repaint).toHaveBeenCalledOnce();
    adapter.dispose();
    expect(layoutSlot(root)).toBeUndefined();
    expect(layoutSlot(inherited)).toStrictEqual(replacement);
    expect(root[LAYOUT_NODE]()).toBe(node);
  });

  test("A borrowed layout hook forwards the other stack to the predecessor", () => {
    const { root } = viewport();
    const other = viewport();
    const native = root[LAYOUT_NODE];
    const otherNode = other.root[LAYOUT_NODE]();
    const nodes = new Map([
      [root, native.call(root)],
      [other.root, otherNode],
    ]);
    const predecessor = vi.fn<typeof native>(function (this: typeof root) {
      return present(nodes.get(this));
    });
    setLayout(root, predecessor);
    const adapter = createHostAdapter(host(root).tui, identity);
    const installed = root[LAYOUT_NODE];
    expect(installed.call(other.root)).toBe(otherNode);
    expect(predecessor.mock.contexts).toStrictEqual([root, other.root]);
    adapter.dispose();
  });

  test("An installed lease is not probed again on widget render", () => {
    const { root } = viewport();
    const native = root[LAYOUT_NODE]();
    const predecessor = vi.fn<() => typeof native>(() => native);
    setLayout(root, predecessor);
    const { tui, repaint } = host(root);
    const adapter = createHostAdapter(tui, identity);
    const installed = root[LAYOUT_NODE];
    expect(adapter.render(40)).toStrictEqual([]);
    expect(adapter.render(80)).toStrictEqual([]);
    expect(root[LAYOUT_NODE]).toBe(installed);
    expect(predecessor).toHaveBeenCalledOnce();
    expect(repaint).toHaveBeenCalledOnce();
  });

  test("An inherited delegate forwarding through the current slot does not recurse", () => {
    const { root } = viewport();
    const control = { delta: 0, last: root[LAYOUT_NODE]() };
    const wrapper = vi.fn<Root[typeof LAYOUT_NODE]>(forwarding(root[LAYOUT_NODE], control));
    installPredecessor(root, { value: wrapper, configurable: true });
    const adapter = createHostAdapter(host(root).tui, identity);
    wrapper.mockClear();
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(wrapper).toHaveBeenCalledOnce();
    control.delta = 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      const unchanged = root[LAYOUT_NODE]();
      expect(unchanged).toBe(control.last);
      expect(unchanged.gap).toBe(1);
      expect(unchanged.entries).toHaveLength(2);
    }
    control.delta = 0;
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(layoutSlot(root)).toBeUndefined();
    expect(root[LAYOUT_NODE]).toBe(wrapper);
  });

  test.each([false, true])(
    "Discovery does not invoke or shadow an accessor (inherited=%s)",
    (inherited) => {
      const { root } = viewport();
      const native = root[LAYOUT_NODE];
      const get = vi.fn<() => typeof native>(() => native);
      const set = vi.fn<(method: typeof native) => void>();
      const descriptor = { get, set, configurable: true, enumerable: true };
      const owner = accessor(root, inherited, descriptor);
      const original = layoutSlot(owner);
      const { tui, repaint } = host(root);
      const adapter = createHostAdapter(tui, identity);
      expect(adapter.render(40)).toStrictEqual([]);
      expect(layoutSlot(owner)).toStrictEqual(original);
      expect(layoutSlot(root)).toStrictEqual([original, undefined][Number(inherited)]);
      expect(get).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(repaint).not.toHaveBeenCalled();
    },
  );

  test("A probe that disposes itself cannot leave a hook behind", () => {
    const { root } = viewport();
    const native = root[LAYOUT_NODE]();
    const { tui, repaint } = host();
    const adapter = createHostAdapter(tui, identity);
    const probe = () => {
      adapter.dispose();
      return native;
    };
    setLayout(root, probe);
    tui.layoutRoot = root;
    expect(adapter.render(40)).toStrictEqual([]);
    expect(root[LAYOUT_NODE]).toBe(probe);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(repaint).toHaveBeenCalledOnce();
    createHostAdapter(tui, identity);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
  });

  test("Disposal in the second extensibility check leaves only the native pair", () => {
    const { root } = viewport();
    const { tui } = host();
    const adapter = createHostAdapter(tui, identity);
    const check = vi
      .fn<() => boolean>(() => true)
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => {
        adapter.dispose();
        return true;
      });
    const proxy = new Proxy(root, { isExtensible: check });
    tui.layoutRoot = proxy;
    expect(adapter.render(40)).toStrictEqual([]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(layoutSlot(root)).toBeUndefined();
    expect(proxy[LAYOUT_NODE]().entries).toHaveLength(2);
    createHostAdapter(tui, identity);
    expect(proxy[LAYOUT_NODE]().entries).toHaveLength(3);
  });

  test("Recursive discovery on one root installs just one header", () => {
    const { root } = viewport();
    const natural = root[LAYOUT_NODE]();
    const { tui } = host();
    const adapter = createHostAdapter(tui, identity);
    const probe = vi
      .fn<() => typeof natural>(() => natural)
      .mockImplementationOnce(() => {
        adapter.render(40);
        return natural;
      });
    setLayout(root, probe);
    tui.layoutRoot = root;
    expect(adapter.render(40)).toStrictEqual([]);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(root[LAYOUT_NODE]).toBe(probe);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("Nested discovery hands ownership back to a successful outer probe", () => {
    const a = viewport().root;
    const b = viewport().root;
    const natural = a[LAYOUT_NODE]();
    const { tui } = host();
    const adapter = createHostAdapter(tui, identity);
    const probe = vi
      .fn<() => typeof natural>(() => natural)
      .mockImplementationOnce(() => {
        tui.layoutRoot = b;
        adapter.render(40);
        expect(b[LAYOUT_NODE]().entries).toHaveLength(3);
        tui.layoutRoot = a;
        return natural;
      });
    setLayout(a, probe);
    tui.layoutRoot = a;
    adapter.render(40);
    expect(a[LAYOUT_NODE]().entries).toHaveLength(3);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
    adapter.dispose();
    expect(a[LAYOUT_NODE]).toBe(probe);
    expect(a[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("A failed outer probe releases every stale hook before returning", () => {
    const { a, b, tui, adapter, probe, visited } = failedProbe();
    tui.layoutRoot = a;
    expect(adapter.render(40)).toStrictEqual([]);
    expect(visited).toStrictEqual([3]);
    expect(a[LAYOUT_NODE]).toBe(probe);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(layoutSlot(b)).toBeUndefined();
    adapter.dispose();
    expect(a[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test.each(["gap", "metadata"] as const)(
    "Reentrant disposal while reading %s cannot return a retired header",
    (property) => {
      const { root } = viewport();
      const native = root[LAYOUT_NODE]();
      let output = native;
      setLayout(root, () => output);
      const adapter = createHostAdapter(host(root).tui, identity);
      const saved = root[LAYOUT_NODE];
      expect(saved.call(root).entries).toHaveLength(3);
      const metadata = vi.fn<() => string>(() => "tag");
      const value = { ...native };
      Object.defineProperty(value, "metadata", {
        get: metadata,
        enumerable: true,
        configurable: true,
      });
      output = value;
      expect(saved.call(root).entries).toHaveLength(3);
      metadata.mockClear();
      Object.defineProperty(value, property, {
        enumerable: true,
        get: () => {
          adapter.dispose();
          return propertyValue(property, metadata);
        },
      });
      expect(saved.call(root)).toBe(value);
      expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
      expect(metadata).toHaveBeenCalledTimes(Number(property === "metadata"));
    },
  );

  test("Reentry from stale deletion after a failed probe does not strand a new hook", () => {
    const reentered = vi.fn<(output: ReadonlyArray<string>) => void>();
    const { a, b, tui, adapter } = failedProbe((target, key) => {
      const deleted = Reflect.deleteProperty(target, key);
      reentered(adapter.render(40));
      return deleted;
    });
    tui.layoutRoot = a;
    adapter.render(40);
    expect(reentered.mock.calls).toStrictEqual([[[]]]);
    adapter.render(40);
    expect(a[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(a[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("Reentry before deletion can return to the old root without competing with release", () => {
    const root = viewport().root;
    const b = viewport().root;
    const { tui } = host();
    const adapter = createHostAdapter(tui, identity);
    const reentry = vi.fn<(target: typeof root, key: PropertyKey) => boolean>(
      (target: typeof root, key: PropertyKey) => Reflect.deleteProperty(target, key),
    );
    reentry.mockImplementationOnce((target, key) => {
      tui.layoutRoot = a;
      adapter.render(40);
      return Reflect.deleteProperty(target, key);
    });
    const a = new Proxy(root, { deleteProperty: reentry });
    tui.layoutRoot = a;
    adapter.render(40);
    expect(a[LAYOUT_NODE]().entries).toHaveLength(3);
    tui.layoutRoot = b;
    adapter.render(40);
    expect(reentry).toHaveBeenCalledOnce();
    adapter.render(40);
    expect(a[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(a[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("A root whose stale release failed once can be rediscovered and released", async () => {
    const release = vi.fn<(target: Root, key: PropertyKey) => boolean>(
      (target: ReturnType<typeof viewport>["root"], key: PropertyKey) =>
        Reflect.deleteProperty(target, key),
    );
    release.mockImplementationOnce(() => {
      throw new Error("B can't be released");
    });
    const { a, b, tui, adapter, visited } = failedProbe(release);
    tui.layoutRoot = a;
    await allowHostError(() => adapter.render(40));
    expect(visited).toStrictEqual([3]);
    expect(release).toHaveBeenCalledOnce();
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
    tui.layoutRoot = b;
    adapter.render(40);
    expect(b[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(b[LAYOUT_NODE]().entries).toHaveLength(2);
  });

  test("A self-replacing probe cannot overwrite the new descriptor or trigger a repaint", () => {
    const { root } = viewport();
    const native = root[LAYOUT_NODE];
    function foreign(this: typeof root) {
      return native.call(this);
    }
    const descriptor = { value: foreign, writable: false, configurable: true, enumerable: true };
    setLayout(root, function (this: typeof root) {
      Object.defineProperty(this, LAYOUT_NODE, descriptor);
      return native.call(this);
    });
    const { tui, repaint } = host(root);
    createHostAdapter(tui, identity);
    expect(layoutSlot(root)).toStrictEqual(descriptor);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(2);
    expect(repaint).not.toHaveBeenCalled();
    const adapter = createHostAdapter(tui, identity);
    expect(root[LAYOUT_NODE]().entries).toHaveLength(3);
    adapter.dispose();
    expect(layoutSlot(root)).toStrictEqual(descriptor);
  });
});

function failedProbe(
  deleteProperty?: ProxyHandler<ReturnType<typeof viewport>["root"]>["deleteProperty"],
) {
  const a = viewport().root;
  const b = new Proxy(viewport().root, deleteProperty ? { deleteProperty } : {});
  const natural = a[LAYOUT_NODE]();
  const { tui } = host();
  const adapter = createHostAdapter(tui, identity);
  const visited: Array<number> = [];
  const probe = vi
    .fn<() => typeof natural>(() => natural)
    .mockImplementationOnce(() => {
      tui.layoutRoot = b;
      adapter.render(40);
      visited.push(b[LAYOUT_NODE]().entries.length);
      tui.layoutRoot = a;
      throw new Error("A probe failed");
    });
  setLayout(a, probe);
  return { a, b, tui, adapter, probe, visited };
}

async function allowHostError(action: () => ReadonlyArray<string>) {
  await Promise.resolve()
    .then(action)
    .catch(() => undefined);
}

type Root = ReturnType<typeof viewport>["root"];

function installPredecessor(root: Root, descriptor: PropertyDescriptor): object {
  const proto: object | null = Reflect.getPrototypeOf(root);
  const owner = Object.defineProperty({}, LAYOUT_NODE, descriptor);
  Reflect.setPrototypeOf(owner, proto);
  Object.setPrototypeOf(root, owner);
  return owner;
}

function accessor(root: Root, inherited: boolean, descriptor: PropertyDescriptor): object {
  return inherited
    ? installPredecessor(root, descriptor)
    : Object.defineProperty(root, LAYOUT_NODE, descriptor);
}

function forwarding(
  native: Root[typeof LAYOUT_NODE],
  control: { delta: number; last: ReturnType<Root[typeof LAYOUT_NODE]> },
) {
  let entered = false;
  return function wrapper(this: Root) {
    if (entered) {
      return native.call(this);
    }
    entered = true;
    try {
      const next = this[LAYOUT_NODE]();
      control.last = { ...next, gap: next.gap + control.delta };
      return control.last;
    } finally {
      entered = false;
    }
  };
}

function propertyValue(property: "gap" | "metadata", metadata: () => string) {
  return property === "gap" ? 0 : metadata();
}
