import { describe, expect, test } from "vitest";
import { groupId } from "../fingerprint.ts";
import { deriveGroups } from "../queue.ts";
import { resolveEvent, signal } from "./events.ts";

const claudeGroup = groupId("pi-claude", "read: ENOENT");

describe("deriveGroups", () => {
  test("clears a resolved group and reopens it on a new record", () => {
    const resolved = deriveGroups([
      signal({ n: 1, session: "a" }),
      signal({ n: 2, session: "b" }),
      resolveEvent(3, claudeGroup),
    ]);

    expect(resolved[0]).toMatchObject({ status: "resolved", records: 0, ready: false, rank: 0 });
    expect(resolved[0]?.resolution).toStrictEqual({
      commit: "abc1234",
      layer: "architecture",
      at: resolved[0]?.lastAt,
    });

    const reopened = deriveGroups([
      signal({ n: 1, session: "a" }),
      resolveEvent(2, claudeGroup),
      signal({ n: 3, session: "c" }),
    ]);

    expect(reopened[0]).toMatchObject({ status: "reopened", records: 1, sessions: 1 });
  });

  test("shows the latest record as a short example", () => {
    const groups = deriveGroups([
      signal({ n: 1, session: "a", error: "first" }),
      signal({ n: 2, session: "b", error: `latest\n${"y".repeat(200)}` }),
    ]);

    expect(groups[0]?.example.startsWith("latest y")).toBe(true);
    expect(groups[0]?.example).toHaveLength(80);
  });
});
