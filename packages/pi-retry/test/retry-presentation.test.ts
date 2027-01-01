import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { ProcessTerminal, TuiAltScreen } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { registerRetry } from "../retry";
import type { RetryContext, RetryHandlers } from "../retry";
import { assistantEntry, fakePi, userEntry } from "./fake-pi";
import { scenario } from "./support/scenario";

const edit = { entries: [{ type: "context_edit", targetId: "a1", replacement: null }] };
const failed = assistantEntry("a1", "error", "Connection error.");

function custom(customType: string): AgentMessage {
  return { role: "custom", customType, content: customType, display: true, timestamp: 0 };
}

type Hook = { [Name in keyof RetryHandlers]: [Name, RetryHandlers[Name]] }[keyof RetryHandlers];

function withWidgetProbe() {
  const h = fakePi();
  const widget = vi.fn<RetryContext["ui"]["setWidget"]>();
  registerRetry(
    {
      ...h.pi,
      on(...[name, handler]: Hook) {
        if (name === "agent_before_settle") {
          h.pi.on(name, (event, ctx) =>
            handler(event, { ...ctx, ui: { ...ctx.ui, setWidget: widget } }),
          );
        }
      },
    },
    h.deps,
  );
  return { h, widget };
}

describe("retry presentation", () => {
  test("renders the pause icon in warning, the target in muted and the cancellation hint in dim", () => {
    const { h, widget } = withWidgetProbe();
    expect(h.beforeSettle("error", [failed])).toStrictEqual(edit);
    expect(widget.mock.calls.map(([key]) => key)).toStrictEqual(["retry"]);
    const factory = widget.mock.lastCall?.[1];
    const tui = new TuiAltScreen(new ProcessTerminal());
    const rendered = factory?.(tui, { fg: (color, text) => `<${color}>${text}</${color}>` });
    expect(rendered?.render(200).join("\n").trim()).toBe(
      "<warning>⏸ </warning><muted>Provider error · attempt 1 · target t+1m · </muted><dim>/retry off to cancel</dim>",
    );
  });

  test.each(["retry", "auto-resume"])(
    "renders the %s marker dimly, including a fallback for non-text content",
    (type) => {
      const h = scenario();
      expect(h.renderMarker("Retried offline", type)).toBe("↻ Retried offline");
      expect(h.renderMarker([{ type: "text", text: "not a string" }], type)).toBe("↻");
      const fg = vi.fn<(color: string, text: string) => string>((_color, text) => text);
      const host = {
        ...h.pi,
        registerMessageRenderer: vi.fn<typeof h.pi.registerMessageRenderer>(
          h.pi.registerMessageRenderer,
        ),
      };
      const { mock } = host.registerMessageRenderer;
      registerRetry(host, h.deps);
      const renderer = mock.calls.find(([name]) => name === type)?.[1];
      renderer?.(
        { content: "Exact text" },
        { expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
        { fg },
      );
      expect(fg.mock.calls).toStrictEqual([["dim", "↻ Exact text"]]);
    },
  );

  test("filters only retry markers while preserving the transcript and order of its model context", () => {
    const h = scenario();
    const kept = [...userEntry("u1").messages, ...failed.messages, custom("other")];
    const original = [
      custom("retry"),
      ...kept,
      custom("auto-resume"),
      custom("retry"),
      custom("other-after"),
    ];
    Object.freeze(original);
    expect(h.context(original)).toStrictEqual({ messages: [...kept, custom("other-after")] });
    expect(original).toStrictEqual([
      custom("retry"),
      ...kept,
      custom("auto-resume"),
      custom("retry"),
      custom("other-after"),
    ]);
    expect(h.context(kept)).toBeUndefined();
    expect(h.context([])).toBeUndefined();
  });
});
