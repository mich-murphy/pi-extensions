import { describe, expect, test } from "vitest";
import { selectSessions, skipDefects } from "./skips.ts";
import type { Skip } from "./skips.ts";

const target = { id: 7, action: "send", reason: "noTarget" } as const satisfies Skip;
const sender = { id: 8, action: "send", reason: "noSender" } as const satisfies Skip;
const expected = [target, sender];
const history = { session: 74, events: [], runs: [], notices: [], compactions: [], users: [] };

describe("replay coverage", () => {
  test("checks skips by call and reason without imposing an order", () => {
    expect(skipDefects([sender, target], expected)).toStrictEqual([]);
  });

  test.each([
    [{ ...target, id: 9 }, "[replay:9] send noTarget"],
    [{ ...target, action: "update" }, "[replay:7] update noTarget"],
    [{ ...target, reason: "noSender" }, "[replay:7] send noSender"],
  ] as const)("rejects a different skipped call with the same total: %j", (wrong, label) => {
    expect(skipDefects([wrong, sender], expected)).toStrictEqual([
      `unexpected skip ${label}`,
      "missing skip [replay:7] send noTarget",
    ]);
  });

  test("accepts an existing selected session", () => {
    expect(selectSessions([history], "74")).toStrictEqual({ selected: [history], defects: [] });
  });

  test("rejects a missing selected session even alongside an existing one", () => {
    expect(selectSessions([history], "74,75")).toStrictEqual({
      selected: [history],
      defects: ["session 75: not found"],
    });
  });
});
