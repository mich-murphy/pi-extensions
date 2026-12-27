import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { TestCase } from "@hegeldev/hegel";
import { booleans, integers, sampledFrom } from "@hegeldev/hegel/generators";
import { describe, test, vi } from "vitest";
import {
  getThemeByName,
  SYSTEM_THEME_NAME,
} from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme";
import {
  LAYOUT_NODE,
  getLayoutNode,
} from "../../../node_modules/@earendil-works/pi-tui/dist/layout-node";
import { reachRun } from "../../../test-support/hegel-reach";
import { propertySettings, propertyTimeout } from "../../../test-support/hegel-settings";
import { createHostAdapter } from "../host";
import scrollback from "../index";
import type { ScrollCommandContext, ScrollRegistration } from "../index";
import { propertyTui, propertyViewport } from "./fixtures/property-viewport";

const settings = propertySettings(80);
const timeout = propertyTimeout(5000, 80);

type Native = ReturnType<typeof propertyViewport>;
type Root = Native["root"];

const descriptor = (root: Root) => Object.getOwnPropertyDescriptor(root, LAYOUT_NODE);

const incompatible = {
  "locked own": (f: Native) =>
    Object.defineProperty(f.root, LAYOUT_NODE, {
      configurable: false,
      value: f.root[LAYOUT_NODE],
    }),
  "sealed inherited": (f: Native) => Object.preventExtensions(f.root),
  "wrong primary": (f: Native) => Reflect.set(f.transcript, "primary", false),
  "wrong gap": (f: Native, gap: number) => Reflect.set(f.root, "gap", gap),
  "wrong width accessor": (f: Native) => Reflect.set(f.transcript, "getContentWidth", null),
};

function checkInvalidDocument(f: Native, invalid: unknown) {
  const { transcript } = f;
  f.render();
  transcript.scrollTo(6);
  assert.equal(f.render()[0], "❯ earlier");
  const node = getLayoutNode(f.root);
  assert.ok(node?.type === "vstack");
  const visibility = node.entries[0]?.visible;
  assert.ok(visibility);
  const original = transcript.children[0];
  Reflect.set(transcript.children, "0", invalid);
  assert.equal(visibility({ width: 40, height: 10 }), false);
  Reflect.set(transcript.children, "0", original);
  assert.equal(f.render()[0], "❯ earlier", "invalid document must not poison later discovery");
}

function driveDiscovery(tc: TestCase, hit: (label: string) => void) {
  const drift = tc.draw(
    sampledFrom([
      "locked own",
      "sealed inherited",
      "wrong primary",
      "wrong gap",
      "wrong width accessor",
    ] as const),
    "drift",
  );
  const gap = tc.draw(integers({ minValue: 1, maxValue: 5 }), "gap");
  const invalid = tc.draw(sampledFrom([null, { render: 1 }, { children: [] }]), "invalid document");
  const bad = propertyViewport();
  incompatible[drift](bad, gap);
  const before = descriptor(bad.root);
  const method = bad.root[LAYOUT_NODE];
  const { tui, request } = propertyTui();
  tui.setLayoutRoot(bad.root);
  request.mockClear();
  const adapter = createHostAdapter(tui, (text) => text);

  try {
    adapter.render(40);
    assert.deepEqual(descriptor(bad.root), before);
    assert.equal(bad.root[LAYOUT_NODE], method);
    assert.equal(request.mock.calls.length, 0);
    hit(drift);

    const next = propertyViewport();
    tui.setLayoutRoot(next.root);
    adapter.render(40);
    checkInvalidDocument(next, invalid);
    hit("rediscovered");
  } finally {
    adapter.dispose();
  }
}

type Handler = Parameters<ScrollRegistration["on"]>[1];
type Command = Parameters<ScrollRegistration["registerCommand"]>[1];

function lifecycle(tui: ReturnType<typeof propertyTui>["tui"]) {
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  const session = SessionManager.inMemory("/repo", { id: "session-a" });
  scrollback({
    appendEntry: (customType, data) => {
      session.appendCustomEntry(customType, data);
    },
    on: (name, handler) => {
      handlers.set(name, handler);
    },
    registerCommand: (name, options) => {
      commands.set(name, options);
    },
  });
  const theme = getThemeByName(SYSTEM_THEME_NAME);
  assert.ok(theme);
  const bg = vi.spyOn(theme, "bg").mockImplementation((_color, text) => text);
  let widget: (Component & { dispose?: () => void }) | undefined;
  const ctx: ScrollCommandContext = {
    mode: "tui",
    sessionManager: session,
    ui: {
      theme,
      notify: () => undefined,
      setWidget: (_key, factory) => {
        widget?.dispose?.();
        widget = factory?.(tui, theme);
      },
    },
  };
  const command = commands.get("scrollback");
  assert.ok(command);

  return {
    bg,
    widget: () => widget,
    start: () => handlers.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx),
    quit: () =>
      handlers.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx),
    toggle: async (value: "on" | "off") => command.handler(value, ctx),
  };
}

function mountedRoot(label: string, own: boolean) {
  const f = propertyViewport(label);
  if (own) {
    Object.defineProperty(f.root, LAYOUT_NODE, {
      enumerable: true,
      configurable: true,
      value: f.root[LAYOUT_NODE],
    });
  }
  f.render();
  f.transcript.scrollTo(6);

  return { ...f, original: descriptor(f.root), header: `❯ ${label}` };
}

function retainedWrapper(root: Root) {
  const patched = root[LAYOUT_NODE];

  return () => patched.call(root);
}

function assertRetired(
  session: ReturnType<typeof lifecycle>,
  retired: Component | undefined,
  delegate: () => ReturnType<Root[typeof LAYOUT_NODE]>,
) {
  session.bg.mockClear();
  assert.deepEqual(retired?.render(40), []);
  assert.equal(delegate().entries.length, 2, "retained adapter method must become inert");
  assert.equal(session.bg.mock.calls.length, 0);
}

async function driveLifecycle(tc: TestCase, hit: (label: string) => void) {
  const ownFirst = tc.draw(booleans(), "first root has own descriptor");
  const release = tc.draw(sampledFrom(["restart", "quit", "off"] as const), "release two roots by");
  const first = mountedRoot("earlier", ownFirst);
  const second = mountedRoot("later", !ownFirst);
  const { tui } = propertyTui();
  const session = lifecycle(tui);
  tui.setLayoutRoot(first.root);
  session.start();
  const retired = session.widget();
  assert.equal(first.render()[0], first.header);
  tui.setLayoutRoot(second.root);
  retired?.render(40);
  assert.equal(second.render()[0], second.header);
  const delegate = retainedWrapper(second.root);
  const releaseBy = {
    restart: session.start,
    quit: session.quit,
    off: async () => session.toggle("off"),
  };

  if (release === "restart") {
    tui.setLayoutRoot(undefined);
  }
  await releaseBy[release]();
  for (const view of [first, second]) {
    assert.deepEqual(descriptor(view.root), view.original, "restore each owned descriptor");
    assert.notEqual(view.render()[0], view.header);
  }
  hit(release);
  assertRetired(session, retired, delegate);
  await checkForeignWrapper(session, tui, first, second);
  hit("root switched while off; foreign wrapper survives");
}

async function checkForeignWrapper(
  session: ReturnType<typeof lifecycle>,
  tui: ReturnType<typeof propertyTui>["tui"],
  first: Native,
  second: Native,
) {
  await session.toggle("off");
  tui.setLayoutRoot(first.root);
  await session.toggle("on");
  assert.equal(first.render()[0], "❯ earlier");
  const wrapper = retainedWrapper(first.root);
  Object.defineProperty(first.root, LAYOUT_NODE, { value: wrapper });
  const retired = session.widget();
  await session.toggle("off");
  tui.setLayoutRoot(second.root);
  assert.equal(first.root[LAYOUT_NODE], wrapper);
  assertRetired(session, retired, wrapper);
  assert.notEqual(first.render()[0], "❯ earlier");
  assert.notEqual(second.render()[0], "❯ later");
  assert.equal(session.bg.mock.calls.length, 0, "foreign wrapper cannot revive theme callbacks");
}

describe("scroll host properties", () => {
  test(
    "near-native drift fails closed and a later compatible root is discovered",
    async () =>
      reachRun(
        settings,
        [
          "locked own",
          "sealed inherited",
          "wrong primary",
          "wrong gap",
          "wrong width accessor",
          "rediscovered",
        ],
        driveDiscovery,
      ),
    timeout,
  );

  test(
    "session transitions retire all owned hooks but preserve later wrappers",
    async () =>
      reachRun(
        settings,
        ["restart", "quit", "off", "root switched while off; foreign wrapper survives"],
        driveLifecycle,
      ),
    timeout,
  );
});
