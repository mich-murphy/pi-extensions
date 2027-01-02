import type { State } from "@antithesishq/bombadil/terminal";
import { screenRows, typedText } from "../../../../test-support/bombadil-screen.ts";

const HANDLED_INPUT = /^input-handled:(?<handled>\d+) (?<size>\d+x\d+)$/u;

export const KEYS_PI_SCROLLS_WITH_BEFORE_EXTENSIONS_SEE_THEM = ["\u001B[5~", "\u001B[6~"] as const;

export type Sample = Pick<State, "grid" | "lastAction">;
export type Frame<Screen> = { settled: boolean; pressed: string | null; screen: Screen };

function handledInput(state: Sample): number | null {
  const { columns, rows } = state.grid.size;
  const marker = screenRows(state)
    .map((row) => HANDLED_INPUT.exec(row)?.groups)
    .find((groups) => groups?.size === `${columns}x${rows}`);
  return marker === undefined ? null : Number(marker.handled);
}

function countedLength(typed: string): number {
  let counted = typed;
  for (const scrollKey of KEYS_PI_SCROLLS_WITH_BEFORE_EXTENSIONS_SEE_THEM) {
    counted = counted.replaceAll(scrollKey, "");
  }
  return counted.length;
}

export function settledScreens<Screen>(
  readScreen: (state: Sample) => Screen,
): (state: Sample) => Frame<Screen> {
  let latest: { state: Sample; frame: Frame<Screen> } | undefined;
  let screen: Screen | undefined;
  let handled = 0;
  let pending: string | null = null;

  const read = (state: Sample): Frame<Screen> => {
    const typed = typedText(state);
    if (typed !== null) {
      pending = (pending ?? "") + typed;
    }
    const received = handledInput(state);
    if (received === null || received < handled + countedLength(pending ?? "")) {
      return { settled: false, pressed: null, screen: screen ?? readScreen(state) };
    }
    const pressed = pending;
    screen = readScreen(state);
    handled = received;
    pending = null;
    return { settled: true, pressed, screen };
  };

  return (state) => {
    if (latest?.state !== state) {
      latest = { state, frame: read(state) };
    }
    return latest.frame;
  };
}
