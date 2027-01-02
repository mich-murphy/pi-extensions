import { stripVTControlCharacters } from "node:util";
import { getKeybindings, setKeybindings } from "@earendil-works/pi-tui";
import type { Component, Focusable } from "@earendil-works/pi-tui";
import { getThemeByName } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { testKeybindings, testTui } from "../../../../test-support/pi-tui.ts";
import type { ToggleDialogFactory } from "../../index.ts";

const themeKey = Symbol.for("@earendil-works/pi-coding-agent:theme");

export type MenuSize = { columns: number; rows: number };
export type MenuConfig = Partial<MenuSize> & {
  keybindings?: Parameters<ToggleDialogFactory>[2];
  initiallyFocused?: boolean;
};
export type MenuView = {
  readonly component: Component;
  readonly closeCount: number;
  press: (...keys: Array<string>) => void;
  resize: (size: Partial<MenuSize>) => void;
  render: (width?: number) => ReadonlyArray<string>;
  lines: (width?: number) => Array<string>;
  focus: (focused: boolean) => void;
};

function canFocus(component: Component): component is Component & Focusable {
  return "focused" in component && typeof component.focused === "boolean";
}

export async function driveMenu(
  factory: ToggleDialogFactory,
  config: MenuConfig = {},
  done: () => void = () => undefined,
): Promise<MenuView> {
  const theme = getThemeByName("system");
  if (theme === undefined) {
    throw new Error("Pi's system theme is missing");
  }
  const tui = testTui(config.rows ?? 24);
  const size = { columns: config.columns ?? 80, rows: config.rows ?? 24 };
  Object.defineProperties(tui.terminal, {
    rows: { get: () => size.rows },
    columns: { get: () => size.columns },
  });
  tui.requestRender = () => undefined;
  const keybindings = config.keybindings ?? testKeybindings();
  const during = <T>(run: () => T): T => {
    const previousTheme = Object.getOwnPropertyDescriptor(globalThis, themeKey);
    const previousKeys = getKeybindings();
    Reflect.set(globalThis, themeKey, theme);
    setKeybindings(keybindings);
    try {
      return run();
    } finally {
      setKeybindings(previousKeys);
      if (previousTheme) {
        Object.defineProperty(globalThis, themeKey, previousTheme);
      } else {
        Reflect.deleteProperty(globalThis, themeKey);
      }
    }
  };
  let closes = 0;
  const component = await during(async () =>
    factory(tui, theme, keybindings, () => {
      closes += 1;
      done();
    }),
  );
  const focus = (focused: boolean) => {
    during(() => {
      if (canFocus(component)) {
        component.focused = focused;
      }
    });
  };
  if (config.initiallyFocused !== false) {
    focus(true);
  }
  const render = (width = size.columns) => during(() => component.render(width));
  return {
    component,
    get closeCount() {
      return closes;
    },
    press: (...keys) => {
      during(() => {
        for (const key of keys) {
          if (closes > 0) {
            break;
          }
          component.handleInput?.(key);
        }
      });
    },
    resize: (dimensions) => {
      Object.assign(size, dimensions);
      component.invalidate();
    },
    render,
    lines: (width) => render(width).map((line) => stripVTControlCharacters(line)),
    focus,
  };
}
