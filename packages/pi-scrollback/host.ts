import { isDeepStrictEqual } from "node:util";
import { stripTerminalSequences, VStack } from "@earendil-works/pi-tui";
import type { Component, ScrollView, StackEntry, TUI } from "@earendil-works/pi-tui";
import { Option, Predicate, Schema } from "effect";
import { contextRow, labelPrompts, promptSpans, selectPrompt } from "./context";
import type { PromptIndex, PromptSpan } from "./context";

const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");

type RenderComponent = Pick<Component, "render">;

const Render = Schema.declare<Component["render"]>((value): value is Component["render"] =>
  Predicate.isFunction(value),
);

const RenderableComponent = Schema.Struct({ render: Render });
const isComponent = Schema.is(RenderableComponent);
const decodeHost = Schema.decodeUnknownOption(
  Schema.Struct({ layoutRoot: Schema.declare<RenderComponent>(isComponent) }),
);

const isNativeStack = Schema.is(
  Schema.Struct({
    type: Schema.Literal("vstack"),
    gap: Schema.Literal(0),
    align: Schema.Literal("stretch"),
    entries: Schema.Tuple([
      Schema.Struct({
        component: RenderableComponent,
        basis: Schema.Literal(0),
        grow: Schema.Literal(1),
        shrink: Schema.Literal(1),
        minSize: Schema.Literal(1),
        maxSize: Schema.optional(Schema.Undefined),
        visible: Schema.optional(Schema.Undefined),
      }),
      Schema.Struct({
        component: RenderableComponent,
        basis: Schema.Literal("auto"),
        grow: Schema.Literal(0),
        shrink: Schema.Literal(1),
        minSize: Schema.Literal(1),
        maxSize: Schema.optional(Schema.Undefined),
        visible: Schema.optional(Schema.Undefined),
      }),
    ]),
  }),
);

const isNativeScroll = Schema.is(
  Schema.Struct({
    primary: Schema.Literal(true),
    isFollowingEnd: Schema.Boolean,
    scrollTop: Schema.Number,
    getContentWidth: Schema.declare<ScrollView["getContentWidth"]>(
      (value): value is ScrollView["getContentWidth"] => Predicate.isFunction(value),
    ),
    scrollTo: Schema.declare<ScrollView["scrollTo"]>((value): value is ScrollView["scrollTo"] =>
      Predicate.isFunction(value),
    ),
    updateLayout: Schema.declare<ScrollView["updateLayout"]>(
      (value): value is ScrollView["updateLayout"] => Predicate.isFunction(value),
    ),
    children: Schema.Array(Schema.Unknown),
  }),
);

const hasChildren = Schema.is(Schema.Struct({ children: Schema.Array(Schema.Unknown) }));
const hasText = Schema.is(Schema.Struct({ text: Schema.String }));

function* userComponents(component: RenderComponent): Generator<RenderComponent> {
  if (component.constructor.name === "UserMessageComponent") {
    yield component;

    return;
  }

  if (!hasChildren(component)) {
    return;
  }

  for (const child of component.children) {
    if (isComponent(child)) {
      yield* userComponents(child);
    }
  }
}

type UserRecord = {
  readonly component: RenderComponent;
  readonly block: ReadonlyArray<string>;
  readonly start: number;
  readonly source: string | undefined;
  readonly text: string;
};

type UserBlock = { readonly component: RenderComponent; readonly block: ReadonlyArray<string> };

type PromptState = {
  readonly document: RenderComponent;
  readonly width: number;
  readonly raw: ReadonlyArray<string>;
  readonly lines: Array<string>;
  readonly users: ReadonlyArray<UserRecord>;
  readonly spans: ReadonlyArray<PromptSpan>;
  readonly index: PromptIndex;
};

function firstDifference(previous: ReadonlyArray<string>, next: ReadonlyArray<string>): number {
  const limit = Math.min(previous.length, next.length);
  let index = 0;

  while (index < limit && previous[index] === next[index]) {
    index++;
  }

  return index;
}

function sameLines(previous: ReadonlyArray<string>, next: ReadonlyArray<string>): boolean {
  return (
    previous === next ||
    (previous.length === next.length && previous.every((line, index) => line === next[index]))
  );
}

function promptSource(component: RenderComponent): string | undefined {
  return hasText(component) ? component.text : undefined;
}

function promptText(source: string | undefined): string {
  return source === undefined ? "" : source.replaceAll(/\s+/gu, " ").trim();
}

function keptUsers(
  previous: ReadonlyArray<UserRecord>,
  blocks: ReadonlyArray<UserBlock>,
  changed: number,
): Array<UserRecord> {
  const kept: Array<UserRecord> = [];

  for (const [position, record] of previous.entries()) {
    const next = blocks[position];

    if (
      next?.component !== record.component ||
      !sameLines(record.block, next.block) ||
      record.start < 0 ||
      record.start + record.block.length > changed
    ) {
      break;
    }

    const source = promptSource(next.component);
    kept.push(
      source === record.source
        ? { ...record, block: next.block }
        : { ...record, block: next.block, source, text: promptText(source) },
    );
  }

  return kept;
}

function placeUsers(
  blocks: ReadonlyArray<UserBlock>,
  raw: ReadonlyArray<string>,
  lines: Array<string>,
  from: number,
): Array<UserRecord> {
  const placed: Array<UserRecord> = [];
  let cursor = from;

  for (const { component, block } of blocks) {
    while (cursor < raw.length && !block.every((line, offset) => raw[cursor + offset] === line)) {
      cursor++;
    }

    const source = promptSource(component);

    if (cursor >= raw.length || block.length === 0) {
      placed.push({ component, block, start: -1, source, text: "" });
      continue;
    }

    for (const [offset, line] of block.entries()) {
      lines[cursor + offset] = line;
    }

    placed.push({ component, block, start: cursor, source, text: promptText(source) });
    cursor += block.length;
  }

  return placed;
}

function stableLength(
  previous: PromptState | undefined,
  raw: ReadonlyArray<string>,
  kept: number,
): number {
  if (previous === undefined) {
    return 0;
  }

  const changed = firstDifference(previous.raw, raw);
  const stale = previous.users.slice(kept).find((record) => record.start >= 0);

  return Math.min(changed, stale?.start ?? changed);
}

function keptSpans(previous: PromptState | undefined, stable: number) {
  const spans = previous?.spans ?? [];

  return spans.slice(0, spans.findLastIndex((span) => span.end < stable) + 1);
}

function buildPrompts(
  previous: PromptState | undefined,
  document: RenderComponent,
  raw: ReadonlyArray<string>,
  width: number,
): PromptState {
  const usable = previous?.document === document && previous.width === width ? previous : undefined;

  const blocks = Array.from(userComponents(document), (component) => ({
    component,
    block: component.render(width),
  }));

  const kept =
    usable === undefined ? [] : keptUsers(usable.users, blocks, firstDifference(usable.raw, raw));

  const stable = stableLength(usable, raw, kept.length);
  const lines = usable?.lines ?? [];
  lines.length = stable;

  for (let index = stable; index < raw.length; index++) {
    lines.push(stripTerminalSequences(raw[index] ?? ""));
  }

  const last = kept.at(-1);
  const from = last === undefined ? 0 : last.start + last.block.length;
  const users = [...kept, ...placeUsers(blocks.slice(kept.length), raw, lines, from)];
  const reused = keptSpans(usable, stable);
  const scanFrom = (reused.at(-1)?.end ?? -1) + 1;
  const spans = [...reused, ...promptSpans(lines, scanFrom)];
  const texts = users.flatMap((record) => (record.start >= 0 ? [record.text] : []));

  return { document, width, raw, lines, users, spans, index: labelPrompts(spans, texts) };
}

export function promptIndexCache(): (
  document: Pick<Component, "render">,
  lines: ReadonlyArray<string>,
  width: number,
) => PromptIndex {
  let state: PromptState | undefined;

  return (document: RenderComponent, lines: ReadonlyArray<string>, width: number) => {
    if (state?.document !== document || state.raw !== lines || state.width !== width) {
      state = buildPrompts(state, document, lines, width);
    }

    return state.index;
  };
}

function nativeLayout(node: unknown) {
  if (!isNativeStack(node)) {
    return undefined;
  }

  const [{ component: scroll }, { component: dock }] = node.entries;
  return isNativeScroll(scroll) ? { node, scroll, dock } : undefined;
}

function inheritedLayout(root: RenderComponent): PropertyDescriptor | undefined {
  for (
    let owner = Reflect.getPrototypeOf(root);
    owner !== null;
    owner = Reflect.getPrototypeOf(owner)
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, LAYOUT_NODE);
    if (descriptor !== undefined) {
      return descriptor;
    }
  }

  return undefined;
}

const nativeStackLayout: unknown = inheritedLayout(VStack.prototype)?.value;

type NativeLayout = NonNullable<ReturnType<typeof nativeLayout>>;

function stickyEntry(
  { scroll, dock }: NativeLayout,
  muted: (text: string) => string,
  isActive: () => boolean,
): StackEntry {
  let text: string | undefined;
  let shown = false;
  let laidOutWidth: number | undefined;
  const promptsFor = promptIndexCache();
  let header: { text: string | undefined; component: Component } | undefined;

  return {
    get component() {
      if (header === undefined || header.text !== text) {
        const label = text;
        header = {
          text,
          component: {
            render: (width) =>
              !isActive() || label === undefined ? [] : [muted(contextRow(label, width))],
            invalidate: () => undefined,
          },
        };
      }

      return header.component;
    },
    basis: 1,
    grow: 0,
    shrink: 0,
    minSize: 1,
    visible(viewport) {
      if (!isActive()) {
        return false;
      }

      const wasShown = shown;
      shown = false;
      text = undefined;

      const width = scroll.getContentWidth(viewport.width);
      const rewrapped = width !== laidOutWidth;
      laidOutWidth = width;

      if (scroll.isFollowingEnd || viewport.height < 3) {
        return false;
      }

      const document = scroll.children[0];

      if (!isComponent(document)) {
        return false;
      }

      const lines = document.render(width);

      const height = Math.max(1, viewport.height - Math.max(1, dock.render(viewport.width).length));

      if (rewrapped) {
        scroll.updateLayout(lines.length, height, () => undefined);
      }

      const currentHeight = Math.max(1, height - (wasShown && !rewrapped ? 1 : 0));

      if (height < 2 || scroll.scrollTop >= Math.max(0, lines.length - currentHeight)) {
        return false;
      }

      text = selectPrompt(promptsFor(document, lines, width), scroll.scrollTop);
      shown = text !== undefined;

      return isActive() && shown;
    },
  };
}

function attachRoot(
  root: RenderComponent,
  muted: (text: string) => string,
  canAttach: () => boolean,
) {
  const own = Object.getOwnPropertyDescriptor(root, LAYOUT_NODE);
  const inherited = inheritedLayout(root);
  let method: unknown;
  try {
    method = LAYOUT_NODE in root ? root[LAYOUT_NODE] : undefined;
  } catch {
    return undefined;
  }

  if (
    typeof method !== "function" ||
    typeof nativeStackLayout !== "function" ||
    !Object.isExtensible(root) ||
    own?.configurable === false
  ) {
    return undefined;
  }
  const source = own ?? inherited;
  const delegate = (target: RenderComponent) => {
    const live: unknown = source?.get === undefined ? method : source.get.call(target);
    const node: unknown =
      typeof live === "function" ? Function.prototype.call.call(live, target) : undefined;
    return node;
  };
  const base = nativeStackLayout;
  let callingPredecessor = false;
  try {
    if (nativeLayout(delegate(root)) === undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  if (
    !canAttach() ||
    !Object.isExtensible(root) ||
    !isDeepStrictEqual(own, Object.getOwnPropertyDescriptor(root, LAYOUT_NODE)) ||
    !isDeepStrictEqual(inherited, inheritedLayout(root))
  ) {
    return undefined;
  }

  let active = true;
  let current: { scroll: RenderComponent; dock: RenderComponent; entry: StackEntry } | undefined;
  const enumerable = own?.enumerable ?? false;

  function patched(this: RenderComponent) {
    if (this !== root || callingPredecessor) {
      const forwarded: unknown = this === root ? base.call(root) : delegate(this);
      return forwarded;
    }

    let node: unknown;
    callingPredecessor = true;
    try {
      node = delegate(this);
    } catch (error) {
      current = undefined;
      throw error;
    } finally {
      callingPredecessor = false;
    }

    const layout = nativeLayout(node);
    if (!active || layout === undefined) {
      current = undefined;
      return node;
    }

    if (current?.scroll !== layout.scroll || current.dock !== layout.dock) {
      const entry: StackEntry = stickyEntry(layout, muted, () => current?.entry === entry);
      current = { scroll: layout.scroll, dock: layout.dock, entry };
    }

    return { ...layout.node, entries: [current.entry, ...layout.node.entries] };
  }

  const installed = { value: patched, configurable: true, writable: true, enumerable };
  Object.defineProperty(root, LAYOUT_NODE, installed);
  return {
    root,
    release() {
      active = false;
      current = undefined;
      if (!isDeepStrictEqual(installed, Object.getOwnPropertyDescriptor(root, LAYOUT_NODE))) {
        return;
      }

      if (own === undefined) {
        Reflect.deleteProperty(root, LAYOUT_NODE);
      } else {
        Object.defineProperty(root, LAYOUT_NODE, own);
      }
    },
  };
}

export function createHostAdapter(
  tui: TUI,
  muted: (text: string) => string,
): Component & { dispose: () => void } {
  let disposed = false;
  let lease: ReturnType<typeof attachRoot>;

  function release(): void {
    lease?.release();
    lease = undefined;
  }

  function discover(): void {
    if (disposed) {
      return;
    }

    const host = decodeHost(tui);
    const root = Option.isSome(host) ? host.value.layoutRoot : undefined;
    if (lease !== undefined && lease.root !== root) {
      release();
    }
    if (root !== undefined && lease === undefined) {
      const attached = attachRoot(root, muted, () => {
        const latest = decodeHost(tui);
        return !disposed && Option.isSome(latest) && latest.value.layoutRoot === root;
      });
      if (attached !== undefined) {
        release();
        lease = attached;
        tui.requestRender();
      }
    }
  }

  discover();

  return {
    render: () => {
      discover();

      return [];
    },
    invalidate: () => undefined,
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      release();
      tui.requestRender();
    },
  };
}
