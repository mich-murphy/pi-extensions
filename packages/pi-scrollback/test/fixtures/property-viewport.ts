import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Text, TuiAltScreen, stripTerminalSequences } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import { Predicate } from "effect";
import { assert, vi } from "vitest";
import { createChatViewport } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport";
import {
  initTheme,
  SYSTEM_THEME_NAME,
} from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme";
import { renderLayoutFrame } from "../../../../node_modules/@earendil-works/pi-tui/dist/layout";
import {
  getLayoutNode,
  LAYOUT_NODE,
} from "../../../../node_modules/@earendil-works/pi-tui/dist/layout-node";
import type { StackLayoutNode } from "../../../../node_modules/@earendil-works/pi-tui/dist/layout-node";
import { testTui } from "../../../../test-support/pi-tui";

initTheme(SYSTEM_THEME_NAME);

export function propertyTui() {
  const tui = new TuiAltScreen(testTui().terminal);
  const request = vi.spyOn(tui, "requestRender").mockImplementation(() => undefined);

  return { tui, request };
}

export function numberedRows(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`).join("\n");
}

function isNativeStack(
  root: Component,
): root is Component & { [LAYOUT_NODE]: () => StackLayoutNode } {
  return (
    LAYOUT_NODE in root &&
    Predicate.isFunction(root[LAYOUT_NODE]) &&
    getLayoutNode(root)?.type === "vstack"
  );
}

export function propertyViewport(label = "earlier", dockRows = 3) {
  const prompt = new UserMessageComponent(label);
  const output = new Text(numberedRows("answer-", 24), 0, 0);
  const editor = new Text(numberedRows("dock-", dockRows), 0, 0);
  const document = new Container();
  document.addChild(prompt);
  document.addChild(output);
  const empty = new Container();
  const { root, transcript } = createChatViewport({
    document,
    pendingMessages: empty,
    status: empty,
    editor,
    footer: empty,
    scrollbar: "hidden",
  });
  assert(isNativeStack(root));
  const repaint = vi.fn<() => void>();
  const render = (width = 40, height = 10) =>
    renderLayoutFrame(root, width, height, repaint).lines.map(plainRow);

  return { root, transcript, document, prompt, output, editor, render, repaint };
}

export function plainRow(line: string): string {
  return stripTerminalSequences(line).trimEnd();
}
