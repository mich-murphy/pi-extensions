import { describe, expect, test } from "vitest";
import { inputChoice, selectChoice } from "../onboarding/dialog.js";
import { dialog } from "./onboarding-fixtures.js";

describe("attended RPC dialog validation", () => {
  test.each(["forged response"])(
    "a select answer outside the offered set (%s) is back",
    async (answer) => {
      await expect(selectChoice(dialog([answer]), "Title", ["A", "B"])).resolves.toBeUndefined();
    },
  );
  test("an offered answer is returned with the 120 s timeout", async () => {
    const ctx = dialog(["B"]);
    await expect(selectChoice(ctx, "Title", ["A", "B"])).resolves.toBe("B");
    expect(ctx.ui.select).toHaveBeenCalledWith("Title", ["A", "B"], { timeout: 120_000 });
  });
  test("an aborted signal answers nothing and shows nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    const ctx = { ...dialog(["A"]), signal: controller.signal };
    await expect(selectChoice(ctx, "Title", ["A"])).resolves.toBeUndefined();
    await expect(inputChoice(ctx, "Title", "x")).resolves.toBeUndefined();
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });
  test.each(["print"] as const)("%s mode refuses mutations", async (mode) => {
    await expect(selectChoice(dialog([], mode), "Title", ["A"])).rejects.toThrow("attended RPC");
    await expect(inputChoice(dialog([], mode), "Title", "x")).rejects.toThrow("attended RPC");
  });
});
