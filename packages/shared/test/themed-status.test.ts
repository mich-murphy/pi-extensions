import { describe, expect, test } from "vitest";
import { themedUi } from "../../../test-support/themed-ui.ts";
import { setThemedStatus } from "../themed-status.ts";

describe("themed status", () => {
  test("a theme change repaints the latest status through one widget that draws nothing", () => {
    const host = themedUi();
    setThemedStatus(host.ui, "demo", (theme) => theme.fg("dim", "first"));
    setThemedStatus(host.ui, "demo", (theme) => theme.fg("dim", "second"));
    expect(host.statuses.get("demo")).toBe("<dark:dim>second");
    host.switchTheme("light");
    expect(host.statuses.get("demo")).toBe("<light:dim>second");
    expect(host.placements).toStrictEqual(["belowEditor"]);
    expect([...host.widgets.values()].map((widget) => widget.render())).toStrictEqual([[]]);
  });

  test("a cleared status stays cleared, and one never shown adds no widget", () => {
    const host = themedUi();
    setThemedStatus(host.ui, "demo", () => undefined);
    expect(host.widgets.size).toBe(0);
    setThemedStatus(host.ui, "demo", (theme) => theme.fg("dim", "shown"));
    setThemedStatus(host.ui, "demo", () => undefined);
    host.switchTheme("light");
    expect(host.statuses.get("demo")).toBeUndefined();
  });

  test("the watcher is installed again after Pi clears its widgets", () => {
    const host = themedUi();
    setThemedStatus(host.ui, "demo", (theme) => theme.fg("dim", "before"));
    host.clearWidgets();
    setThemedStatus(host.ui, "demo", (theme) => theme.fg("dim", "after"));
    host.switchTheme("light");
    expect(host.statuses.get("demo")).toBe("<light:dim>after");
  });
});
