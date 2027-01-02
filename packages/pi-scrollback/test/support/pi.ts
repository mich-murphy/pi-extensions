import { Container, ScrollView, VStack, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { vi } from "vitest";
import { UserMessageComponent } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/user-message.js";
import { loadThemeFromPath } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { LAYOUT_NODE } from "../../../../node_modules/@earendil-works/pi-tui/dist/layout-node.js";
import { renderLayoutFrame } from "../../../../node_modules/@earendil-works/pi-tui/dist/layout.js";
import type { LayoutRenderCache } from "../../../../node_modules/@earendil-works/pi-tui/dist/layout.js";
import { testTui } from "../../../../test-support/pi-tui";
import { createHostAdapter } from "../../host";

export { LAYOUT_NODE };

export function useTheme() {
  const path = new URL(
    "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/dark.json",
    import.meta.url,
  );
  const theme = loadThemeFromPath(decodeURIComponent(path.pathname), "256color");
  vi.stubGlobal(Symbol.for("@earendil-works/pi-coding-agent:theme"), theme);
  return theme;
}

export function group(...children: Array<Component>) {
  const container = new Container();
  for (const child of children) {
    container.addChild(child);
  }
  return container;
}

export function user(text: string, display?: string) {
  return new UserMessageComponent(text, undefined, 1, [(markdown) => display ?? markdown]);
}

export function rows(...lines: Array<string>): Component {
  return { render: () => lines, invalidate: () => undefined };
}

export function numbered(prefix: string, count: number, start = 0) {
  return Array.from({ length: count }, (_, index) => `${prefix}${start + index}`);
}

export function viewport(
  document = group(user("earlier"), rows(...numbered("reply-", 30))),
  dockCount = 3,
) {
  const dock = group(rows(...numbered("dock-", dockCount)));
  const scroll = new ScrollView(document, { primary: true, follow: "end", scrollbar: "hidden" });
  const root = new VStack([
    { component: scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
  ]);
  const repaint = vi.fn<() => void>();
  return {
    root,
    scroll,
    dock,
    document,
    repaint,
    frame(width = 40, height = 12, reuse?: LayoutRenderCache) {
      const frame = renderLayoutFrame(root, width, height, repaint, reuse);
      return { ...frame, text: frame.lines.map((line) => stripTerminalSequences(line).trimEnd()) };
    },
  };
}

export function host(layoutRoot?: Component) {
  const tui = Object.assign(testTui(), { layoutRoot });
  const repaint = vi.spyOn(tui, "requestRender").mockImplementation(() => undefined);
  return { tui, repaint };
}

export function layoutSlot(root: object) {
  return Object.getOwnPropertyDescriptor(root, LAYOUT_NODE);
}

export function setLayout(root: Component, method: unknown) {
  Object.defineProperty(root, LAYOUT_NODE, {
    value: method,
    writable: false,
    configurable: true,
    enumerable: true,
  });
}

export function present<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error("Expected a fixture value to be present");
  }
  return value;
}

export function stickySampler(view: ReturnType<typeof viewport>) {
  const adapter = createHostAdapter(host(view.root).tui, (line) => line);
  const entry = present(view.root[LAYOUT_NODE]().entries[0]);
  return {
    adapter,
    measure(width: number) {
      view.scroll.updateLayout(view.document.render(width).length, 3, view.repaint);
    },
    at(top: number, width = 40): ReadonlyArray<string> {
      view.scroll.scrollTo(top);
      return entry.visible?.({ width, height: 4 }) === true ? entry.component.render(80) : [];
    },
  };
}
