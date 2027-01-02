import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

export function showHandledInput({ cwd, ui }: ExtensionContext): void {
  let received = 0;
  let handled = 0;
  ui.setFooter((tui, _theme, footer) => {
    const unsubscribe = ui.onTerminalInput((data) => {
      received += data.length;
      setImmediate(() => {
        handled = received;
        tui.requestRender();
      });
    });
    return {
      render: (width) =>
        [
          cwd,
          `input-handled:${handled} ${width}x${tui.terminal.rows}`,
          [...footer.getExtensionStatuses()]
            .toSorted(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => text)
            .join(" "),
        ].map((line) => truncateToWidth(line, width)),
      invalidate: () => undefined,
      dispose: unsubscribe,
    };
  });
}
