import { describe, expect, test } from "vitest";
import { outcomeLines } from "../onboarding/menu/progress.js";
import { afterSave, NotActiveError } from "../onboarding/outcome.js";

function arrows(text: string): Array<string> {
  return text.split("\n").filter((line) => line.includes("→"));
}

describe("report text never uses → as a separator", () => {
  test.each([
    ["after save", afterSave(new Error("busy"), ["detail"])],
    ["not active", afterSave(new NotActiveError("Pi is busy. Try again when idle."))],
  ])("outcome: %s", (_name, outcome) => {
    expect(arrows(outcomeLines(outcome).join("\n"))).toStrictEqual([]);
  });
});
