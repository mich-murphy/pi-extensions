import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PASTE_START = "\u001B[200~";
const PASTE_END = "\u001B[201~";

export default function inputProbe(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    let received = 0;

    const unsubscribe = ctx.ui.onTerminalInput((data) => {
      const text =
        data.startsWith(PASTE_START) && data.endsWith(PASTE_END)
          ? data.slice(PASTE_START.length, -PASTE_END.length)
          : data;
      received += text.length;
    });

    ctx.ui.setFooter((tui) => ({
      render: (width) => ["", `skills-input: ${received} ${width}x${tui.terminal.rows}`],
      invalidate: () => undefined,
      dispose: unsubscribe,
    }));
  });
}
