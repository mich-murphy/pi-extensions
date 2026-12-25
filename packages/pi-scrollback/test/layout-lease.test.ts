import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { LAYOUT_NODE } from "../../../node_modules/@earendil-works/pi-tui/dist/layout-node";
import { createHostAdapter } from "../host";
import { propertyTui, propertyViewport } from "./fixtures/property-viewport";

const viewport = { width: 40, height: 10 };

type Root = ReturnType<typeof propertyViewport>["root"];

function forwardingLayout(root: Root, gap: () => number) {
  const native = root[LAYOUT_NODE];
  function forward(this: Root): ReturnType<typeof native> {
    const current = this[LAYOUT_NODE];
    const node = (current === forward ? native : current).call(this);
    return { ...node, gap: node.gap + gap() };
  }
  return forward;
}

describe("scrollback layout ownership", () => {
  test("cooperating hook stays live; unsupported allocation is passed through and old paint stays retired", () => {
    const f = propertyViewport("FIRST");
    const g = propertyViewport("SECOND");
    const { root } = f;
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const first = native.call(root);
    const second = g.root[LAYOUT_NODE]();
    const wideGap = { ...first, gap: 2 };
    const capped = { ...first, entries: first.entries.map((entry) => ({ ...entry, maxSize: 5 })) };
    let layout = first;
    let calls = 0;
    function delegate(this: typeof root) {
      assert.equal(this, root);
      calls++;
      return layout;
    }
    const descriptor = { value: delegate, configurable: true, writable: false, enumerable: true };
    Object.defineProperty(root, LAYOUT_NODE, descriptor);
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    try {
      f.render();
      f.transcript.scrollTo(6);
      assert.equal(f.render()[0], "❯ FIRST");
      const before = calls;
      const oldEntry = root[LAYOUT_NODE]().entries[0];
      assert.equal(calls, before + 1, "one live call, not a saved node");
      assert.ok(oldEntry?.visible);
      const oldHeader = oldEntry.component;
      layout = wideGap;
      assert.strictEqual(
        root[LAYOUT_NODE](),
        wideGap,
        "gap drift must return the original node by identity",
      );
      assert.equal(oldEntry.visible(viewport), false);
      assert.deepEqual(oldHeader.render(40), []);
      layout = capped;
      assert.strictEqual(
        root[LAYOUT_NODE](),
        capped,
        "unsupported allocation option is not silently decorated",
      );
      layout = second;
      g.render();
      g.transcript.scrollTo(6);
      const current = root[LAYOUT_NODE]();
      assert.strictEqual(current.entries[1], second.entries[0]);
      assert.strictEqual(current.entries[2], second.entries[1]);
      assert.equal(f.render()[0], "❯ SECOND", "must read live scroll and dock, not the first pair");
      assert.equal(oldEntry.visible(viewport), false);
      assert.deepEqual(oldHeader.render(40), []);
      const secondEntry = current.entries[0];
      assert.ok(secondEntry?.visible);
      layout = first;
      assert.equal(f.render()[0], "❯ FIRST");
      assert.equal(secondEntry.visible(viewport), false, "same lease, replaced pair retired");
      assert.deepEqual(oldHeader.render(40), []);
    } finally {
      adapter.dispose();
      assert.deepEqual(Object.getOwnPropertyDescriptor(root, LAYOUT_NODE), descriptor);
    }
  });

  test("A to B to A uses later delegating wrapper without reclaiming it on detach", () => {
    const a = propertyViewport("A");
    const b = propertyViewport("B");
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    try {
      tui.setLayoutRoot(a.root);
      adapter.render(40);
      a.render();
      a.transcript.scrollTo(6);
      assert.equal(a.render()[0], "❯ A");
      const saved = a.root[LAYOUT_NODE];
      const wrapper = () => saved.call(a.root);
      const descriptor = { value: wrapper, configurable: true, writable: false, enumerable: true };
      Object.defineProperty(a.root, LAYOUT_NODE, descriptor);
      adapter.render(40);
      assert.deepEqual(Object.getOwnPropertyDescriptor(a.root, LAYOUT_NODE), descriptor);
      assert.equal(a.render()[0], "❯ A");
      tui.setLayoutRoot(b.root);
      adapter.render(40);
      assert.deepEqual(Object.getOwnPropertyDescriptor(a.root, LAYOUT_NODE), descriptor);
      assert.equal(wrapper().entries.length, 2);
      assert.notEqual(a.render()[0], "❯ A");
      b.render();
      b.transcript.scrollTo(6);
      assert.equal(b.render()[0], "❯ B");
      tui.setLayoutRoot(a.root);
      adapter.render(40);
      assert.equal(a.root[LAYOUT_NODE]().entries.length, 3, "no stacked duplicate");
      assert.equal(a.render()[0], "❯ A");
      adapter.dispose();
      assert.deepEqual(Object.getOwnPropertyDescriptor(a.root, LAYOUT_NODE), descriptor);
      assert.equal(wrapper().entries.length, 2);
    } finally {
      adapter.dispose();
    }
  });

  test("an inherited wrapper forwarding through the current slot sees a fresh native layout", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    let gap = 0;
    const forward = forwardingLayout(root, () => gap);
    const wrapper = { [LAYOUT_NODE]: forward };
    Object.setPrototypeOf(wrapper, Reflect.getPrototypeOf(root));
    Object.setPrototypeOf(root, wrapper);
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    try {
      assert.equal(root[LAYOUT_NODE]().entries.length, 3);
      gap = 1;
      assert.equal(root[LAYOUT_NODE]().gap, 1);
      assert.equal(root[LAYOUT_NODE]().gap, 1);
      gap = 0;
      assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    } finally {
      adapter.dispose();
    }
    assert.equal(root[LAYOUT_NODE], forward);
  });

  test("disposal during deferred discovery leaves the slot alone", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const { root } = propertyViewport();
    const native = root[LAYOUT_NODE];
    const stop = () => {
      adapter.dispose();
      return native.call(root);
    };
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: stop });
    tui.setLayoutRoot(root);
    adapter.render(40);
    assert.equal(root[LAYOUT_NODE], stop);
    assert.equal(root[LAYOUT_NODE]().entries.length, 2);
  });

  test("a render nested in discovery leaves no header behind after disposal", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const { root } = propertyViewport();
    const native = root[LAYOUT_NODE];
    const renderOnce = vi
      .fn<() => ReturnType<typeof native>>(() => native.call(root))
      .mockImplementationOnce(() => {
        adapter.render(40);
        return native.call(root);
      });
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: renderOnce });
    tui.setLayoutRoot(root);
    adapter.render(40);
    assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    assert.equal(root[LAYOUT_NODE], renderOnce);
    assert.equal(root[LAYOUT_NODE]().entries.length, 2);
  });

  test("a layout behind a getter and setter is left alone", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const descriptor = {
      get: () => native,
      set: () => undefined,
      configurable: true,
      enumerable: false,
    };
    Object.defineProperty(root, LAYOUT_NODE, descriptor);
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    assert.deepEqual(Object.getOwnPropertyDescriptor(root, LAYOUT_NODE), descriptor);
    adapter.dispose();
  });

  test("a hook kept by a later wrapper stops inspecting layouts after disposal", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const onAlign = vi.fn<() => "stretch">(() => "stretch");
    const layout = () =>
      Object.defineProperty({ ...native.call(root) }, "align", { enumerable: true, get: onAlign });
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: layout });
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    const saved = root[LAYOUT_NODE];
    Object.defineProperty(root, LAYOUT_NODE, {
      configurable: true,
      value: () => saved.call(root),
    });
    assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    onAlign.mockClear();
    assert.equal(root[LAYOUT_NODE]().entries.length, 2);
    assert.equal(onAlign.mock.calls.length, 0);
  });

  test("disposal while a layout is copied adds no header", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const onCopy = vi.fn<() => void>();
    const layout = () =>
      Object.defineProperty({ ...native.call(root) }, "metadata", {
        enumerable: true,
        get: onCopy,
      });
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: layout });
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    onCopy.mockImplementationOnce(() => {
      adapter.dispose();
    });
    assert.equal(root[LAYOUT_NODE]().entries.length, 2);
  });

  test("disposal while the hook is being installed leaves no header", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const { root } = propertyViewport();
    const checked = vi
      .fn<() => void>()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        adapter.dispose();
      });
    const watched = new Proxy(root, {
      isExtensible: (target) => {
        checked();
        return Object.isExtensible(target);
      },
    });
    tui.setLayoutRoot(watched);
    adapter.render(40);
    assert.ok(checked.mock.calls.length >= 2);
    assert.equal(watched[LAYOUT_NODE]().entries.length, 2);
  });

  test("a root visited during a probe that fails is released", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const a = propertyViewport("A").root;
    const b = propertyViewport("B").root;
    const fail = () => {
      tui.setLayoutRoot(b);
      adapter.render(40);
      assert.equal(b[LAYOUT_NODE]().entries.length, 3);
      tui.setLayoutRoot(a);
      throw new Error("A probe failed");
    };
    Object.defineProperty(a, LAYOUT_NODE, { configurable: true, value: fail });
    tui.setLayoutRoot(a);
    adapter.render(40);
    assert.equal(b[LAYOUT_NODE]().entries.length, 2);
    adapter.dispose();
  });

  test("a render during release leaves no hook behind after disposal", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const a = propertyViewport("A").root;
    const native = a[LAYOUT_NODE];
    const b = new Proxy(propertyViewport("B").root, {
      deleteProperty: (target, key) => {
        const removed = Reflect.deleteProperty(target, key);
        adapter.render(40);
        return removed;
      },
    });
    const failOnce = vi
      .fn<() => ReturnType<typeof native>>(() => native.call(a))
      .mockImplementationOnce(() => {
        tui.setLayoutRoot(b);
        adapter.render(40);
        tui.setLayoutRoot(a);
        throw new Error("A probe failed");
      });
    Object.defineProperty(a, LAYOUT_NODE, { configurable: true, value: failOnce });
    tui.setLayoutRoot(a);
    adapter.render(40);
    adapter.render(40);
    assert.equal(a[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    assert.equal(a[LAYOUT_NODE]().entries.length, 2);
    assert.equal(b[LAYOUT_NODE]().entries.length, 2);
  });

  test("a root gets its header back after a release that throws", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const a = propertyViewport("A").root;
    const onRemove = vi.fn<() => void>().mockImplementationOnce(() => {
      throw new Error("B can't be released");
    });
    const b = new Proxy(propertyViewport("B").root, {
      deleteProperty: (target, key) => {
        onRemove();
        return Reflect.deleteProperty(target, key);
      },
    });
    const fail = () => {
      tui.setLayoutRoot(b);
      adapter.render(40);
      tui.setLayoutRoot(a);
      throw new Error("A probe failed");
    };
    Object.defineProperty(a, LAYOUT_NODE, { configurable: true, value: fail });
    tui.setLayoutRoot(a);
    assert.throws(() => adapter.render(40), /can't be released/u);
    tui.setLayoutRoot(b);
    adapter.render(40);
    assert.equal(b[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    assert.equal(b[LAYOUT_NODE]().entries.length, 2);
  });

  test("a root shown again just before its hook is removed gets its header back", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const onRemove = vi.fn<() => void>();
    const a = new Proxy(propertyViewport("A").root, {
      deleteProperty: (target, key) => {
        onRemove();
        return Reflect.deleteProperty(target, key);
      },
    });
    onRemove.mockImplementationOnce(() => {
      tui.setLayoutRoot(a);
      adapter.render(40);
    });
    tui.setLayoutRoot(a);
    adapter.render(40);
    tui.setLayoutRoot(propertyViewport("B").root);
    adapter.render(40);
    adapter.render(40);
    assert.equal(a[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    assert.equal(a[LAYOUT_NODE]().entries.length, 2);
  });

  test("a layout isn't copied after disposal while it is checked", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const onGap = vi.fn<() => void>();
    const onCopy = vi.fn<() => void>();
    const layout = () =>
      Object.defineProperties(
        { ...native.call(root) },
        {
          gap: {
            enumerable: true,
            get: () => {
              onGap();
              return 0;
            },
          },
          metadata: { enumerable: true, get: onCopy },
        },
      );
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: layout });
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    onCopy.mockClear();
    onGap.mockImplementationOnce(() => {
      adapter.dispose();
    });
    root[LAYOUT_NODE]();
    assert.equal(onCopy.mock.calls.length, 0);
  });

  test("a root visited while another is probed is released", () => {
    const { tui } = propertyTui();
    const adapter = createHostAdapter(tui, (text) => text);
    const a = propertyViewport("A").root;
    const b = propertyViewport("B").root;
    const native = a[LAYOUT_NODE];
    const visitB = vi
      .fn<() => ReturnType<typeof native>>(() => native.call(a))
      .mockImplementationOnce(() => {
        tui.setLayoutRoot(b);
        adapter.render(40);
        tui.setLayoutRoot(a);
        return native.call(a);
      });
    Object.defineProperty(a, LAYOUT_NODE, { configurable: true, value: visitB });
    tui.setLayoutRoot(a);
    adapter.render(40);
    assert.equal(a[LAYOUT_NODE]().entries.length, 3);
    adapter.dispose();
    assert.equal(a[LAYOUT_NODE]().entries.length, 2);
    assert.equal(b[LAYOUT_NODE]().entries.length, 2);
  });

  test("disposal while a layout is checked adds no header", () => {
    const { root } = propertyViewport();
    const { tui } = propertyTui();
    const native = root[LAYOUT_NODE];
    const onGap = vi.fn<() => void>();
    const layout = () => {
      const node = native.call(root);
      return Object.defineProperty({ ...node }, "gap", {
        enumerable: true,
        get: () => {
          onGap();
          return node.gap;
        },
      });
    };
    Object.defineProperty(root, LAYOUT_NODE, { configurable: true, value: layout });
    tui.setLayoutRoot(root);
    const adapter = createHostAdapter(tui, (text) => text);
    assert.equal(root[LAYOUT_NODE]().entries.length, 3);
    onGap.mockImplementationOnce(() => {
      adapter.dispose();
    });
    const patched = root[LAYOUT_NODE];
    assert.equal(patched.call(root).entries.length, 2);
  });

  test("discovery never clobbers a hook that replaces itself during compatibility probing", () => {
    const f = propertyViewport();
    const { tui, request } = propertyTui();
    const root = f.root;
    const native = root[LAYOUT_NODE];
    const replacement = () => native.call(root);
    const next = { value: replacement, configurable: true, writable: false, enumerable: true };
    Object.defineProperty(root, LAYOUT_NODE, {
      configurable: true,
      value() {
        Object.defineProperty(root, LAYOUT_NODE, next);
        return native.call(root);
      },
    });
    tui.setLayoutRoot(root);
    request.mockClear();
    const adapter = createHostAdapter(tui, (text) => text);
    try {
      assert.deepEqual(Object.getOwnPropertyDescriptor(root, LAYOUT_NODE), next);
      assert.equal(request.mock.calls.length, 0);
    } finally {
      adapter.dispose();
    }
  });
});
